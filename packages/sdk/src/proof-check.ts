import { firstAnswer, secondNodeOf } from "./rpc-nodes.js";
import type { Deployment } from "./deployment.js";
import { base64Encode, base64UrlDecode, bytesToHex, concatBytes, hexToBytes } from "./bytes.js";
import { decodeContractId, encodeContractId } from "./muxed-core.js";

/**
 * Compares the recorded proofs and contract code with the public ledger. Runs in a browser as well
 * as on the command line and talks to public Stellar servers only, without a key and without an SDK.
 */

/** Stellar's public Testnet servers. The web app may connect to these three, to the second node of `rpc-nodes.ts` and to its own origin, nothing else. */
export const STELLAR_TESTNET = {
  rpcUrl: "https://soroban-testnet.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
  friendbotUrl: "https://friendbot.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
} as const;

export interface ContractCall {
  contract: string;
  fn: string;
  /** The first argument when it is a u64, as every invoice number is. */
  firstU64: bigint | null;
}

/** What the ledger says about one transaction. */
export interface LedgerTransaction {
  successful: boolean;
  ledger: number;
  feeBumped: boolean;
  /** Null when the transaction calls no contract, for example a classic payment. */
  call: ContractCall | null;
}
export type ReadTransaction = (hash: string) => Promise<LedgerTransaction>;

export interface ProofCheck {
  step: number;
  txHash: string;
  /** `contract.function` as the ledger has it. */
  call: string;
  transactions: number;
  problems: string[];
  /** True when Horizon gave no answer for one of the transactions, which says nothing about the proof. */
  unanswered: boolean;
}

const u32 = (b: Uint8Array, at: number): number => new DataView(b.buffer, b.byteOffset).getUint32(at);

/** XDR tags of the three argument types that the check reads. */
const SCV_U64 = 5;
const SCV_SYMBOL = 15;
const SCV_ADDRESS = 18;
const ADDRESS_CONTRACT = 1;

function decodeCall(parameters: { value: string }[]): ContractCall | null {
  const [address, name, first] = parameters.slice(0, 3).map((p) => base64UrlDecode(p.value));
  if (!address || !name || u32(address, 0) !== SCV_ADDRESS || u32(address, 4) !== ADDRESS_CONTRACT || u32(name, 0) !== SCV_SYMBOL) return null;
  return {
    contract: encodeContractId(address.slice(8, 40)),
    fn: new TextDecoder().decode(name.subarray(8, 8 + u32(name, 4))),
    firstU64: first && u32(first, 0) === SCV_U64 ? new DataView(first.buffer, first.byteOffset).getBigUint64(4) : null,
  };
}

interface HorizonOperation {
  type: string;
  function?: string;
  parameters?: { value: string }[];
  transaction: { successful: boolean; ledger: number; fee_bump_transaction?: unknown };
}

const NOT_FOUND = "not on the ledger";

/** Horizon keeps every Testnet transaction until the next reset. Retries cover a dropped connection. */
export const horizonReader =
  (horizonUrl: string): ReadTransaction =>
  async (hash) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(`${horizonUrl}/transactions/${hash}/operations?join=transactions&limit=1`, { signal: AbortSignal.timeout(15_000) });
        if (res.status === 404) throw new Error(NOT_FOUND);
        if (!res.ok) throw new TypeError(`Horizon answered HTTP ${res.status}`);
        const op = ((await res.json()) as { _embedded: { records: HorizonOperation[] } })._embedded.records[0];
        if (!op) throw new Error(NOT_FOUND);
        return {
          successful: op.transaction.successful,
          ledger: op.transaction.ledger,
          feeBumped: op.transaction.fee_bump_transaction !== undefined,
          call: op.type === "invoke_host_function" && op.function?.endsWith("InvokeContract") ? decodeCall(op.parameters ?? []) : null,
        };
      } catch (e) {
        if (attempt >= 3 || (e as Error).message === NOT_FOUND) throw e;
        await new Promise((r) => setTimeout(r, 1_000 * 2 ** attempt));
      }
    }
  };

const FUNCTION_OF_TITLE = /^(paidmark-[a-z-]+)\.([a-z_]+)/;
const FUNCTION_OF_LABEL = /^([a-z]+(?:_[a-z]+)+)\b/;

export type RecordedProofs = Pick<Deployment, "proofs"> & {
  contracts: Record<"fxGuard" | "accountFactory" | "escrow", { contractId: string }> & { income?: { contractId: string } };
};

/** Compares every recorded proof with the transaction on the ledger: outcome, ledger, contract, function, invoice, fee bump. */
export async function checkProofs(read: ReadTransaction, d: RecordedProofs, onChecked?: (check: ProofCheck) => void): Promise<ProofCheck[]> {
  const ids: Record<string, string> = {
    "paidmark-fx-guard": d.contracts.fxGuard.contractId,
    "paidmark-account-factory": d.contracts.accountFactory.contractId,
    "paidmark-escrow": d.contracts.escrow.contractId,
    ...(d.contracts.income ? { "paidmark-income": d.contracts.income.contractId } : {}),
  };
  const checkOne = async (p: Deployment["proofs"][number]): Promise<ProofCheck> => {
    const problems: string[] = [];
    let unanswered = false;
    const related = (p.relatedTxs ?? []) as { label: string; txHash: string }[];
    const look = async (hash: string, what: string): Promise<LedgerTransaction | null> => {
      try {
        const tx = await read(hash);
        if (!tx.successful) problems.push(`${what} failed on the ledger`);
        return tx;
      } catch (e) {
        problems.push(`${what}: ${(e as Error).message}`);
        if ((e as Error).message !== NOT_FOUND) unanswered = true;
        return null;
      }
    };
    const [main, ...others] = await Promise.all([look(p.txHash, "the transaction"), ...related.map((r) => look(r.txHash, r.label))]);
    const call = main?.call ?? null;
    if (main) {
      const [, contract, fn] = FUNCTION_OF_TITLE.exec(p.title) ?? [null, null, "transfer"];
      if (main.ledger !== p.ledger) problems.push(`recorded ledger ${p.ledger}, really ${main.ledger}`);
      if (call?.fn !== fn) problems.push(`recorded as ${fn}, really ${call?.fn ?? "no contract call"}`);
      if (contract && ids[contract] && call?.contract !== ids[contract]) problems.push(`called ${call?.contract}, not ${contract}`);
      if (main.feeBumped !== p.feeBumped) problems.push(`fee bump recorded as ${p.feeBumped}, really ${main.feeBumped}`);
      // create_invoice returns the number instead of taking it, and claim_held_share takes the recipient.
      if (p.invoiceId !== undefined && call && call.firstU64 !== null && call.firstU64 !== BigInt(p.invoiceId)) problems.push(`recorded for invoice ${p.invoiceId}, really ${call.firstU64}`);
    }
    related.forEach((r, i) => {
      const expected = FUNCTION_OF_LABEL.exec(r.label)?.[1];
      const got = others[i]?.call?.fn;
      if (expected && others[i] && got !== expected) problems.push(`${r.label} really called ${got ?? "no contract"}`);
    });
    const name = Object.entries(ids).find(([, id]) => id === call?.contract)?.[0] ?? (call ? `${call.contract.slice(0, 6)}...${call.contract.slice(-4)}` : "none");
    const check = { step: p.step, txHash: p.txHash, call: `${name}.${call?.fn ?? ""}`, transactions: 1 + related.length, problems, unanswered };
    onChecked?.(check);
    return check;
  };
  const out: ProofCheck[] = [];
  const queue = [...d.proofs].sort((a, b) => a.step - b.step);
  // Horizon limits a client; five proofs at a time stay far below that.
  while (queue.length) out.push(...(await Promise.all(queue.splice(0, 5).map(checkOne))));
  return out;
}

export interface CodeCheck {
  name: string;
  recorded: string;
  /** SHA-256 of the code that the ledger holds, computed here; null when there is none. */
  computed: string | null;
  /** For a deployed contract: the code hash its instance points to. */
  instance: string | null;
  bytes: number;
  ok: boolean;
}

const word = (n: number): Uint8Array => Uint8Array.of(n >>> 24, n >>> 16, n >>> 8, n);
/** XDR `LedgerKey` of a contract's persistent instance entry. */
const instanceKey = (id: string): string => base64Encode(concatBytes(word(6), word(1), decodeContractId(id), word(20), word(1)));
/** XDR `LedgerKey` of uploaded code. */
const codeKey = (hash: string): string => base64Encode(concatBytes(word(7), hexToBytes(hash)));

interface LedgerEntry {
  contract_data?: { contract: string; val: { contract_instance?: { executable: { wasm?: string } } } };
  contract_code?: { hash: string; code: string };
}

/** Downloads the code that runs on the ledger and hashes it here, then compares it with the recorded hash. */
export async function checkCode(rpcUrl: string, contracts: { name: string; wasmHash: string; contractId?: string }[]): Promise<CodeCheck[]> {
  const keys = contracts.flatMap((c) => [codeKey(c.wasmHash), ...(c.contractId ? [instanceKey(c.contractId)] : [])]);
  const ask = async (node: string): Promise<{ entries: { dataJson: LedgerEntry }[] }> => {
    const res = await fetch(node, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLedgerEntries", params: { keys, xdrFormat: "json" } }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`Stellar RPC answered HTTP ${res.status}`);
    const body = (await res.json()) as { result?: { entries: { dataJson: LedgerEntry }[] }; error?: { message: string } };
    if (!body.result) throw new Error(`Stellar RPC: ${body.error?.message ?? "no result"}`);
    return body.result;
  };
  const second = secondNodeOf(rpcUrl);
  const entries = (await (second ? firstAnswer(() => ask(rpcUrl), () => ask(second), { afterMs: 2_000 }) : ask(rpcUrl))).entries.map((e) => e.dataJson);
  return Promise.all(
    contracts.map(async (c) => {
      const code = entries.find((e) => e.contract_code?.hash === c.wasmHash)?.contract_code?.code;
      const bytes = code ? hexToBytes(code) : null;
      const computed = bytes ? bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource))) : null;
      const instance = c.contractId ? (entries.find((e) => e.contract_data?.contract === c.contractId)?.contract_data?.val.contract_instance?.executable.wasm ?? null) : null;
      return { name: c.name, recorded: c.wasmHash, computed, instance, bytes: bytes?.length ?? 0, ok: computed === c.wasmHash && (!c.contractId || instance === c.wasmHash) };
    }),
  );
}
