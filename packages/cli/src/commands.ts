/** Paidmark CLI commands. Each command takes a `Chain` so tests can stub it. */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CURRENCY_SYMBOL,
  PAY_SYMBOLS,
  auditEscrow,
  buildWebAuthnSigScVal,
  bytesToHex,
  createSoftwarePasskey,
  deriveInvoiceAddress,
  explorerTx,
  importSoftwarePasskey,
  formatUsdE7,
  fromE7,
  parseInvoiceAddress,
  payProblem,
  rpIdHash,
  scv,
  signWithSoftwarePasskey,
  symbolToCurrency,
  toE7,
  verifyAssertionLocally,
  PaidmarkContractError,
  type Deployment,
  type EscrowStatsJson,
  type FxHealthJson,
  type FxQuoteJson,
  type InvoiceCurrency,
  type InvoiceJson,
  type MilestoneReceiptJson,
  type PaySymbol,
  type xdr,
} from "@paidmark/sdk";

export interface Chain {
  latestLedger(): Promise<{ sequence: number; protocolVersion: number }>;
  read<T = unknown>(contractId: string, method: string, args?: xdr.ScVal[]): Promise<{ value: T; cpuInstructions: number }>;
}

export type Print = (line: string) => void;

export function findDeployment(start = process.cwd(), explicit?: string): string {
  const candidates: string[] = [];
  if (explicit) candidates.push(resolve(explicit));
  if (process.env.PAIDMARK_DEPLOYMENTS) candidates.push(resolve(process.env.PAIDMARK_DEPLOYMENTS));
  let dir = resolve(start);
  for (let i = 0; i < 6; i++) {
    candidates.push(join(dir, "deployments", "testnet.json"));
    dir = dirname(dir);
  }
  // From any other directory: next to this program in the npm package, or in its repository.
  for (const up of ["..", "../../.."]) candidates.push(join(dirname(fileURLToPath(import.meta.url)), up, "deployments", "testnet.json"));
  const hit = candidates.find((c) => existsSync(c));
  if (!hit) throw new Error("deployments/testnet.json not found; run pnpm deploy:testnet or pass --deployments");
  return hit;
}

export function loadDeployment(path: string): Deployment {
  return JSON.parse(readFileSync(path, "utf8")) as Deployment;
}

/** Reads the demo payer passkey from the environment or the repo .env, if present. */
export function loadDemoPasskey(): { account: string; exported: Parameters<typeof importSoftwarePasskey>[0] } | null {
  let account = process.env.PAIDMARK_DEMO_PAYER_ACCOUNT;
  let encoded = process.env.PAIDMARK_DEMO_PAYER_PASSKEY;
  if (!account || !encoded) {
    try {
      const envPath = join(dirname(dirname(findDeployment())), ".env");
      if (existsSync(envPath)) {
        for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
          const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
          if (m?.[1] === "PAIDMARK_DEMO_PAYER_ACCOUNT") account = m[2];
          if (m?.[1] === "PAIDMARK_DEMO_PAYER_PASSKEY") encoded = m[2];
        }
      }
    } catch {
      return null;
    }
  }
  if (!account || !encoded) return null;
  return { account, exported: JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) };
}

export interface ParsedArgs {
  command: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const [command = "help", ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split("=", 2) as [string, string | undefined];
      if (inline !== undefined) flags[k] = inline;
      else if (rest[i + 1] !== undefined && !rest[i + 1]!.startsWith("--")) flags[k] = rest[++i]!;
      else flags[k] = true;
    } else {
      positional.push(a);
    }
  }
  return { command, positional, flags };
}

export const HELP = `paidmark: live Stellar Testnet (Protocol 30) tools for Paidmark

Commands:
  try [file]                              Sell a file on Testnet, then cheat from both sides; needs no account and no key
  status                                  Ledger, Reflector fiat EUR/USD, USDC, XLM, Chainlink and RedStone prices, escrow stats
  quote --currency EUR --amount 250 --pay XLM
                                          Live paidmark-fx-guard.quote_settlement simulation
  address <invoiceId>                     Derive and verify the CAP-84 W... deposit address
  invoice <invoiceId>                     Live invoice, milestones and receipts
  verify-passkey                          New P-256 passkey, W3C assertion, on-chain verify
  audit                                   Recompute every invoice from its receipts and compare with the escrow's balance (exit 1 on a mismatch)
  verify-deployment                       Hash the code on the ledger and compare it with this repository (exit 1 on a mismatch)
  rescue <file> [--to <address>]          What a recovery file can still reach; with --to, move all of it there without Paidmark's server
  proofs                                  Read every recorded proof transaction from the ledger and compare it with its description (exit 1 on a mismatch)

Flags:
  --deployments <path>                    Path to deployments/testnet.json
  --wasm-dir <path>                       verify-deployment: also compare with the Wasm files built here
  --json                                  Print raw JSON`;

export async function cmdStatus(chain: Chain, d: Deployment, print: Print, json = false): Promise<void> {
  const ledger = await chain.latestLedger();
  const health = (await chain.read<FxHealthJson>(d.contracts.fxGuard.contractId, "health")).value;
  const stats = (await chain.read<EscrowStatsJson>(d.contracts.escrow.contractId, "get_stats")).value;
  if (json) {
    print(JSON.stringify({ ledger, health, stats }, null, 2));
    return;
  }
  print(`Stellar Testnet  protocol ${ledger.protocolVersion}  ledger ${ledger.sequence}`);
  print(`Reflector        EUR/USD ${formatUsdE7(health.eur_usd_e7)}  USDC ${formatUsdE7(health.usdc_usd_e7)}  XLM ${formatUsdE7(health.xlm_usd_e7)}`);
  if (health.secondary_xlm_usd_e7 !== undefined) {
    print(`Chainlink        EUR/USD ${formatUsdE7(health.secondary_eur_usd_e7)}  (${health.eur_deviation_bps} bps apart${health.secondary_eur_fresh ? "" : ", not fresh: skipped"})`);
    print(`RedStone         XLM ${formatUsdE7(health.secondary_xlm_usd_e7)}  USDC ${formatUsdE7(health.secondary_usdc_usd_e7)}  (${health.diverged ? "DIVERGED" : `within ${health.max_deviation_bps} bps`})`);
  }
  print(`Oracle guard     ${health.stale ? "STALE" : "fresh"}  USDC peg ${health.usdc_depeg_healthy ? "healthy" : "DEPEGGED"}`);
  print(
    `Escrow           ${stats.total_invoices} invoices, ${stats.funded_invoices} funded, ${stats.completed_invoices} completed, ${stats.direct_reconciliations} direct reconciliations, next id ${stats.next_invoice_id}`,
  );
  print(`Escrow contract  ${d.contracts.escrow.contractId}`);
}

export async function cmdQuote(chain: Chain, d: Deployment, flags: ParsedArgs["flags"], print: Print): Promise<FxQuoteJson> {
  const currency = String(flags.currency ?? "EUR").toUpperCase() as InvoiceCurrency;
  if (!(currency in CURRENCY_SYMBOL)) throw new Error("--currency must be EUR or USD");
  const pay = String(flags.pay ?? "XLM").toUpperCase();
  if (!(PAY_SYMBOLS as readonly string[]).includes(pay)) throw new Error("--pay must be USDC, EURC or XLM");
  const problem = payProblem(currency, pay as PaySymbol);
  if (problem) throw new Error(problem);
  const amount = toE7(String(flags.amount ?? "100"));
  if (amount <= 0n) throw new Error("--amount must be positive");
  const r = await chain.read<FxQuoteJson>(d.contracts.fxGuard.contractId, "quote_settlement", [
    scv.symbol(CURRENCY_SYMBOL[currency]),
    scv.i128(amount),
    scv.symbol(pay),
  ]);
  const q = r.value;
  if (flags.json) {
    print(JSON.stringify(q, null, 2));
    return q;
  }
  print(`${fromE7(amount, 2)} ${currency} = ${fromE7(q.pay_amount_stroops, 7)} ${pay}`);
  print(`rate ${fromE7(q.fx_rate_e7, 7)} ${pay} per ${currency}  (${CURRENCY_SYMBOL[currency]} ${formatUsdE7(q.invoice_price_e7)}, ${pay} ${formatUsdE7(q.pay_usd_e7)})`);
  print(`invoice value ${formatUsdE7(q.invoice_usd_e7, 2)}  oracle ts ${q.oracle_timestamp}  ledger ${q.ledger_sequence}  cpu ${r.cpuInstructions}`);
  return q;
}

export function cmdAddress(d: Deployment, invoiceId: string | undefined, print: Print): string {
  if (!invoiceId || !/^\d+$/.test(invoiceId)) throw new Error("usage: paidmark address <invoiceId>");
  const w = deriveInvoiceAddress(d.contracts.escrow.contractId, invoiceId);
  const parsed = parseInvoiceAddress(w);
  if (parsed.contractId !== d.contracts.escrow.contractId || parsed.invoiceId !== invoiceId) {
    throw new Error("address round-trip failed");
  }
  print(w);
  print(`contract ${parsed.contractId}  invoice id ${parsed.invoiceId}  (CAP-84 muxed contract address, no memo required)`);
  return w;
}

export async function cmdInvoice(chain: Chain, d: Deployment, invoiceId: string | undefined, print: Print, json = false): Promise<InvoiceJson> {
  if (!invoiceId || !/^\d+$/.test(invoiceId)) throw new Error("usage: paidmark invoice <invoiceId>");
  const inv = (await chain.read<InvoiceJson>(d.contracts.escrow.contractId, "get_invoice", [scv.u64(invoiceId)])).value;
  const receipts = (await chain.read<MilestoneReceiptJson[]>(d.contracts.escrow.contractId, "get_receipts", [scv.u64(invoiceId)])).value;
  if (json) {
    print(JSON.stringify({ invoice: inv, receipts }, null, 2));
    return inv;
  }
  print(`Invoice #${inv.id}  ${inv.reference}  [${inv.status}]`);
  print(`deposit  ${deriveInvoiceAddress(d.contracts.escrow.contractId, invoiceId)}`);
  print(`amount   ${fromE7(inv.invoice_amount_e7, 2)} ${symbolToCurrency(inv.invoice_currency) ?? inv.invoice_currency}  settle in ${inv.pay_symbol}  slippage ${inv.max_slippage_bps} bps`);
  print(`funded   ${fromE7(inv.funded_amount, 7)} ${inv.pay_symbol}  released ${fromE7(inv.released_amount, 7)}  via ${inv.funding_method}`);
  inv.milestones.forEach((m, i) => print(`  milestone ${i + 1}: ${m.label} ${m.bps / 100}%  ${inv.released[i] ? "released" : "pending"}`));
  inv.splits.forEach((s) => print(`  split: ${s.recipient} ${s.bps / 100}%`));
  for (const r of receipts) {
    print(`  receipt for milestone ${Number(r.milestone_index) + 1}: ${fromE7(r.payout_amount, 7)} ${inv.pay_symbol} at ledger ${r.released_ledger}`);
  }
  return inv;
}

/** Prints the audit of the whole escrow; returns whether the books add up. Needs no key. */
export async function cmdAudit(chain: Chain, d: Deployment, print: Print, json = false): Promise<boolean> {
  const r = await auditEscrow(chain, d.contracts.escrow.contractId);
  if (json) {
    print(JSON.stringify(r, null, 2));
    return r.ok;
  }
  for (const i of r.invoices) for (const p of i.problems) print(`MISMATCH invoice #${i.id}: ${p}`);
  for (const t of r.tokens) {
    print(`${t.symbol.padEnd(5)} owed to invoices ${fromE7(t.held, 7)}  tracked ${fromE7(t.tracked, 7)}  held by the contract ${fromE7(t.balance, 7)}`);
    for (const p of t.problems) print(`MISMATCH ${t.symbol}: ${p}`);
  }
  print(`${r.ok ? "The books add up" : "The books DO NOT add up"}: ${r.invoices.length} invoices, ${r.checks} comparisons at ledger ${r.ledger}`);
  return r.ok;
}

export async function cmdVerifyPasskey(
  chain: Chain,
  d: Deployment,
  print: Print,
): Promise<{ verified: boolean; cpuInstructions: number; wrongOriginRejection: string }> {
  const passkey = await createSoftwarePasskey("paidmark.local");
  const challenge = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const sig = await signWithSoftwarePasskey(passkey, challenge);
  const local = await verifyAssertionLocally(passkey.publicKey, sig);
  print(`P-256 public key ${bytesToHex(passkey.publicKey).slice(0, 18)}...  local WebCrypto verify: ${local}`);
  const factory = d.contracts.accountFactory.contractId;
  const pinned = scv.bytes(await rpIdHash(passkey.rpId));
  const r = await chain.read<boolean>(factory, "verify_assertion", [
    scv.bytes(passkey.publicKey),
    scv.bytes(challenge),
    buildWebAuthnSigScVal(sig),
    pinned,
  ]);
  print(`on-chain secp256r1_verify (paidmark-account-factory.verify_assertion, RP ID ${passkey.rpId} pinned): ${r.value}  cpu ${r.cpuInstructions}`);
  // Same key and challenge, signed for another relying party.
  const phishing = await signWithSoftwarePasskey({ ...passkey, rpId: "paidmark-login.evil" }, challenge);
  let wrongOriginRejection = "accepted";
  try {
    await chain.read(factory, "verify_assertion", [scv.bytes(passkey.publicKey), scv.bytes(challenge), buildWebAuthnSigScVal(phishing), pinned]);
  } catch (e) {
    wrongOriginRejection = e instanceof PaidmarkContractError ? (e.errorName ?? e.message) : e instanceof Error ? e.message : String(e);
  }
  print(`wrong-origin assertion (rpId paidmark-login.evil, same key): rejected with ${wrongOriginRejection}`);
  const demo = loadDemoPasskey();
  if (demo && demo.account === d.accounts.demoPayerPasskeyAccount) {
    const pk = await importSoftwarePasskey(demo.exported);
    const c2 = globalThis.crypto.getRandomValues(new Uint8Array(32));
    const s2 = await signWithSoftwarePasskey(pk, c2);
    const r2 = await chain.read<boolean>(demo.account, "verify_assertion_preview", [scv.bytes(c2), buildWebAuthnSigScVal(s2)]);
    print(`deployed paidmark-passkey-account ${demo.account}.verify_assertion_preview: ${r2.value}  cpu ${r2.cpuInstructions}`);
  }
  const proof = d.proofs.find((p) => p.step === 6);
  if (proof) print(`recorded passkey __check_auth release tx: ${explorerTx(proof.txHash)}`);
  return { verified: r.value === true, cpuInstructions: r.cpuInstructions, wrongOriginRejection };
}
