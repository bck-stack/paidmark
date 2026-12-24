import { Address, TransactionBuilder, explorerTx, scValToNative, type Deployment } from "@paidmark/sdk";
import type { Print } from "./commands.js";

/** The parts of a Horizon transaction that the check reads. */
export interface LedgerTransaction {
  successful: boolean;
  ledger: number;
  envelope_xdr: string;
}
export type ReadTransaction = (hash: string) => Promise<LedgerTransaction>;

export interface ProofCheck {
  step: number;
  txHash: string;
  /** `contract.function` as the ledger has it. */
  call: string;
  transactions: number;
  problems: string[];
}

interface Call {
  contract: string;
  fn: string;
  firstArg: unknown;
  feeBumped: boolean;
}

/** What a transaction really called, read from its envelope; null when it is no contract call. */
export function calledFunction(envelopeXdr: string, passphrase: string): Call | null {
  const tx = TransactionBuilder.fromXdr(envelopeXdr, passphrase);
  const feeBumped = "innerTransaction" in tx;
  const op = ("innerTransaction" in tx ? tx.innerTransaction : tx).operations[0];
  if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") return null;
  const { contractAddress, functionName, args } = op.func.invokeContract;
  return { contract: Address.fromScAddress(contractAddress).toString(), fn: functionName.toString(), firstArg: args[0] ? scValToNative(args[0]) : undefined, feeBumped };
}

/** Horizon keeps every Testnet transaction until the next reset. One retry covers a dropped connection. */
export const horizonReader =
  (horizonUrl: string): ReadTransaction =>
  async (hash) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(`${horizonUrl}/transactions/${hash}`, { signal: AbortSignal.timeout(15_000) });
        if (res.ok) return (await res.json()) as LedgerTransaction;
        if (res.status === 404) throw new Error("not on the ledger");
        throw new TypeError(`Horizon answered HTTP ${res.status}`);
      } catch (e) {
        if (attempt >= 3 || (e as Error).message === "not on the ledger") throw e;
        await new Promise((r) => setTimeout(r, 1_000 * 2 ** attempt));
      }
    }
  };

const FUNCTION_OF_TITLE = /^(paidmark-[a-z-]+)\.([a-z_]+)/;
const FUNCTION_OF_LABEL = /^([a-z]+(?:_[a-z]+)+)\b/;

/** Compares every recorded proof with the transaction on the ledger: outcome, ledger, contract, function, invoice, fee bump. */
export async function checkProofs(read: ReadTransaction, d: Deployment): Promise<ProofCheck[]> {
  const ids: Record<string, string> = {
    "paidmark-fx-guard": d.contracts.fxGuard.contractId,
    "paidmark-account-factory": d.contracts.accountFactory.contractId,
    "paidmark-escrow": d.contracts.escrow.contractId,
  };
  const checkOne = async (p: Deployment["proofs"][number]): Promise<ProofCheck> => {
    const problems: string[] = [];
    const related = (p.relatedTxs ?? []) as { label: string; txHash: string }[];
    const look = async (hash: string, what: string): Promise<{ tx: LedgerTransaction; call: Call | null } | null> => {
      try {
        const tx = await read(hash);
        if (!tx.successful) problems.push(`${what} failed on the ledger`);
        return { tx, call: calledFunction(tx.envelope_xdr, d.networkPassphrase) };
      } catch (e) {
        problems.push(`${what}: ${(e as Error).message}`);
        return null;
      }
    };
    const [main, ...others] = await Promise.all([look(p.txHash, "the transaction"), ...related.map((r) => look(r.txHash, r.label))]);
    const call = main?.call ?? null;
    if (main) {
      const [, contract, fn] = FUNCTION_OF_TITLE.exec(p.title) ?? [null, null, "transfer"];
      if (main.tx.ledger !== p.ledger) problems.push(`recorded ledger ${p.ledger}, really ${main.tx.ledger}`);
      if (call?.fn !== fn) problems.push(`recorded as ${fn}, really ${call?.fn ?? "no contract call"}`);
      if (contract && ids[contract] && call?.contract !== ids[contract]) problems.push(`called ${call?.contract}, not ${contract}`);
      if (call && call.feeBumped !== p.feeBumped) problems.push(`fee bump recorded as ${p.feeBumped}, really ${call.feeBumped}`);
      // create_invoice returns the number instead of taking it, and claim_held_share takes the recipient.
      if (p.invoiceId !== undefined && typeof call?.firstArg === "bigint" && call.firstArg !== BigInt(p.invoiceId)) problems.push(`recorded for invoice ${p.invoiceId}, really ${call.firstArg}`);
    }
    related.forEach((r, i) => {
      const expected = FUNCTION_OF_LABEL.exec(r.label)?.[1];
      const got = others[i]?.call?.fn;
      if (expected && others[i] && got !== expected) problems.push(`${r.label} really called ${got ?? "no contract"}`);
    });
    const name = Object.entries(ids).find(([, id]) => id === call?.contract)?.[0] ?? (call ? `${call.contract.slice(0, 6)}...${call.contract.slice(-4)}` : "none");
    return { step: p.step, txHash: p.txHash, call: `${name}.${call?.fn ?? ""}`, transactions: 1 + related.length, problems };
  };
  const out: ProofCheck[] = [];
  const queue = [...d.proofs].sort((a, b) => a.step - b.step);
  // Horizon limits a client; five proofs at a time stay far below that.
  while (queue.length) out.push(...(await Promise.all(queue.splice(0, 5).map(checkOne))));
  return out;
}

/** Prints one line per proof and returns whether the ledger confirms all of them. Needs no key. */
export async function cmdProofs(read: ReadTransaction, d: Deployment, print: Print, json = false): Promise<boolean> {
  const checks = await checkProofs(read, d);
  const ok = checks.every((c) => c.problems.length === 0);
  if (json) {
    print(JSON.stringify({ ok, checks }, null, 2));
    return ok;
  }
  for (const c of checks) {
    print(`${c.problems.length ? "MISMATCH" : "ok      "} #${String(c.step).padEnd(3)} ${c.call.padEnd(48)} ${explorerTx(c.txHash)}`);
    for (const p of c.problems) print(`             ${p}`);
  }
  const n = checks.reduce((sum, c) => sum + c.transactions, 0);
  print(ok ? `The ledger confirms all ${checks.length} proofs (${n} transactions).` : `${checks.filter((c) => c.problems.length).length} of ${checks.length} proofs do not match the ledger.`);
  return ok;
}
