import type { InvoiceJson, MilestoneReceiptJson } from "./deployment.js";
import { splitAmount } from "./fx.js";
import { scv } from "./stellar.js";
import type { xdr } from "@stellar/stellar-sdk";

/**
 * Recomputes the escrow's books from what the contract itself stores. It needs
 * no key, no server of this project and no trust in its website: any RPC node
 * gives the same answer.
 */
export interface AuditedInvoice {
  id: string;
  status: InvoiceJson["status"];
  paySymbol: string;
  token: string;
  funded: string;
  released: string;
  refunded: string;
  held: string;
  receipts: number;
  problems: string[];
}

export interface AuditedToken {
  token: string;
  symbol: string;
  /** Sum of what the invoices still hold. */
  held: string;
  /** What the contract says belongs to invoices. */
  tracked: string;
  /** What the contract owns. */
  balance: string;
  problems: string[];
}

export interface AuditReport {
  ok: boolean;
  ledger: number;
  escrow: string;
  invoices: AuditedInvoice[];
  tokens: AuditedToken[];
  /** Individual comparisons made. */
  checks: number;
}

/** Checks one invoice against its receipts; returns the number of comparisons and what did not match. */
export function auditInvoice(inv: InvoiceJson, receipts: MilestoneReceiptJson[]): { result: AuditedInvoice; checks: number } {
  const problems: string[] = [];
  let checks = 0;
  const same = (what: string, stored: bigint, computed: bigint) => {
    checks++;
    if (stored !== computed) problems.push(`${what}: contract says ${stored}, recomputed ${computed}`);
  };
  const funded = BigInt(inv.funded_amount);
  const refunded = BigInt(inv.refunded_amount);
  const done = new Set<number>();
  let paid = 0n;
  for (const r of receipts) {
    const i = r.milestone_index;
    const last = done.size === inv.milestones.length - 1;
    const due = last ? funded - paid : (funded * BigInt(inv.milestones[i]?.bps ?? 0)) / 10_000n;
    const payout = BigInt(r.payout_amount);
    same(`milestone ${i + 1} payout`, payout, due);
    const shares = splitAmount(payout, inv.splits.map((s) => s.bps));
    checks++;
    const paidOut = r.payouts.every((p, k) => BigInt(p.amount) === shares[k] && p.recipient === inv.splits[k]?.recipient);
    if (r.payouts.length !== inv.splits.length || !paidOut) problems.push(`milestone ${i + 1}: the split differs from the agreed one`);
    checks++;
    if (done.has(i) || inv.released[i] !== true) problems.push(`milestone ${i + 1}: receipt without a matching release`);
    done.add(i);
    paid += payout;
  }
  same("released total", BigInt(inv.released_amount), paid);
  same("released milestones", BigInt(inv.released.filter(Boolean).length), BigInt(done.size));
  const held = funded - paid - refunded;
  if (inv.status === "Draft" || inv.status === "Completed" || inv.status === "Refunded") same("money still held", 0n, held);
  else {
    checks++;
    if (held <= 0n) problems.push(`money still held: ${held} while the invoice is ${inv.status}`);
  }
  return {
    result: { id: String(inv.id), status: inv.status, paySymbol: inv.pay_symbol, token: inv.pay_token, funded: String(funded), released: String(paid), refunded: String(refunded), held: String(held), receipts: receipts.length, problems },
    checks,
  };
}

interface Reader {
  latestLedger(): Promise<{ sequence: number }>;
  read<T = unknown>(contractId: string, method: string, args?: xdr.ScVal[]): Promise<{ value: T }>;
}

async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

async function auditOnce(chain: Reader, escrow: string): Promise<AuditReport> {
  const { sequence } = await chain.latestLedger();
  const ids: string[] = [];
  // The contract returns at most 50 ids per call.
  for (let start = 0; ; start += 50) {
    const part = (await chain.read<string[]>(escrow, "list_invoice_ids", [scv.u32(start), scv.u32(50)])).value;
    ids.push(...part);
    if (part.length < 50) break;
  }
  const audited = await pool(ids, 6, async (id) => {
    const [inv, receipts] = await Promise.all([
      chain.read<InvoiceJson>(escrow, "get_invoice", [scv.u64(id)]),
      chain.read<MilestoneReceiptJson[]>(escrow, "get_receipts", [scv.u64(id)]),
    ]);
    return auditInvoice(inv.value, receipts.value);
  });
  const invoices = audited.map((a) => a.result);
  let checks = audited.reduce((n, a) => n + a.checks, 0);
  const tokens = await pool([...new Set(invoices.map((i) => i.token))], 4, async (token): Promise<AuditedToken> => {
    const mine = invoices.filter((i) => i.token === token);
    const locked = mine.reduce((sum, i) => sum + BigInt(i.held), 0n);
    const [tracked, balance, unpaid] = await Promise.all([
      chain.read<string>(escrow, "tracked_balance", [scv.address(token)]),
      chain.read<string>(token, "balance", [scv.address(escrow)]),
      // Shares kept for recipients that could not be paid.
      chain.read<string>(escrow, "total_held_shares", [scv.address(token)]),
    ]);
    const held = locked + BigInt(unpaid.value);
    const problems: string[] = [];
    if (BigInt(tracked.value) !== held) problems.push(`the invoices hold ${held}, the contract tracks ${tracked.value}`);
    if (BigInt(balance.value) < held) problems.push(`the contract owns ${balance.value}, less than the ${held} it owes`);
    checks += 2;
    return { token, symbol: mine[0]!.paySymbol, held: String(held), tracked: String(tracked.value), balance: String(balance.value), problems };
  });
  const ok = [...invoices, ...tokens].every((x) => x.problems.length === 0);
  return { ok, ledger: sequence, escrow, invoices, tokens, checks };
}

/**
 * Audits every invoice of `escrow`. The reads span a few ledgers, so a payment
 * that lands in between shows as a mismatch; a mismatch counts only when a
 * second full read finds it too.
 */
export async function auditEscrow(chain: Reader, escrow: string): Promise<AuditReport> {
  const first = await auditOnce(chain, escrow);
  return first.ok ? first : auditOnce(chain, escrow);
}
