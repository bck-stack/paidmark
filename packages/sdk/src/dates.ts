import { bpsShare } from "./fx.js";
import type { InvoiceJson } from "./deployment.js";

/** What the day of the payment does to the amount, fixed when the invoice is created. Times are unix seconds, "0" for none. */
export interface DateTermsJson {
  early_until: string;
  early_bps: number;
  due_ts: string;
  late_bps: number;
}

export const NO_DATE_TERMS: DateTermsJson = { early_until: "0", early_bps: 0, due_ts: "0", late_bps: 0 };

type Dated = Pick<InvoiceJson, "dates">;

export type PayStage = "early" | "plain" | "late";

/** Which of the three amounts a payment at `now` (unix seconds) settles. */
export function payStage(inv: Dated, now = Date.now() / 1000): PayStage {
  const { early_until, due_ts } = inv.dates;
  if (now <= Number(early_until)) return "early";
  return Number(due_ts) > 0 && now > Number(due_ts) ? "late" : "plain";
}

/** `amount` with the late fee once the due date has passed; the contract's `with_late_fee`. */
export function withLateFee(inv: Dated, amount: bigint, now?: number): bigint {
  return payStage(inv, now) === "late" ? amount + bpsShare(amount, inv.dates.late_bps) : amount;
}

/** What the invoice keeps of `amount`: an early payment gets its discount back. */
export function afterDiscount(inv: Dated, amount: bigint, now?: number): bigint {
  return payStage(inv, now) === "early" ? bpsShare(amount, 10_000 - inv.dates.early_bps) : amount;
}

/** The creation quote with the late fee a payment at `now` owes. */
export function quotedDue(inv: InvoiceJson, now?: number): bigint {
  return withLateFee(inv, BigInt(inv.quoted_pay_amount_stroops), now);
}

/** Whether a plain transfer of `available` pays the invoice at the live amount `due`; the contract's `direct_lock_amount`. */
export function coversInvoice(inv: InvoiceJson, due: bigint, available: bigint, now?: number): boolean {
  const quoted = quotedDue(inv, now);
  const floor = (v: bigint): bigint => afterDiscount(inv, due === quoted ? v : bpsShare(v, 10_000 - inv.max_slippage_bps), now);
  return available > 0n && available >= floor(due) && available >= floor(quoted);
}
