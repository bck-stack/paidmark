/**
 * Tax reserve and split accounting summary across escrow invoices. Totals
 * come from on-chain invoice state and milestone receipts only, so the
 * summary can be checked against Stellar Expert. Browser safe.
 *
 * Invariant per settlement asset: every funded stroop is either routed to a
 * split recipient, still held in escrow, or refunded to the payer:
 * `settled = routed + held + refunded`, so `stranded = 0`.
 */
import { csvCell } from "./fx.js";
import { plainE7 } from "./bookkeeping.js";

export type SplitRole = "contractor" | "tax" | "studio";

export interface TaxSummaryInvoice {
  id: string;
  status: string;
  pay_symbol: string;
  funded_amount: string;
  released_amount: string;
  refunded_amount?: string;
  locked_pay_usd_e7: string;
}

export interface TaxSummaryReceipt {
  milestone_index: number;
  payout_amount: string;
  payouts: { recipient: string; bps: number; amount: string }[];
}

export interface TaxSummaryEntry {
  invoice: TaxSummaryInvoice;
  receipts: TaxSummaryReceipt[];
}

/** Addresses that are tax vaults or studio/ops accounts; everything else is a contractor payout. */
export interface TaxSummaryRoles {
  taxVaults: string[];
  studioOps: string[];
}

export interface RoleTotals {
  contractor: bigint;
  tax: bigint;
  studio: bigint;
}

export interface TaxSummaryRow {
  invoiceId: string;
  status: string;
  asset: string;
  billedUsdE7: bigint;
  settledStroops: bigint;
  routed: RoleTotals;
  routedUsdE7: RoleTotals;
  heldStroops: bigint;
  refundedStroops: bigint;
  strandedStroops: bigint;
}

export interface AssetTaxTotals extends Omit<TaxSummaryRow, "invoiceId" | "status"> {
  invoices: number;
}

export interface TaxSplitSummary {
  invoices: number;
  /** USD value locked at funding time, summed across assets. */
  billedUsdE7: bigint;
  routedUsdE7: RoleTotals;
  assets: AssetTaxTotals[];
  rows: TaxSummaryRow[];
  strandedStroops: bigint;
  invariantHolds: boolean;
}

const zero = (): RoleTotals => ({ contractor: 0n, tax: 0n, studio: 0n });
const abs = (v: bigint): bigint => (v < 0n ? -v : v);

export function classifyRecipient(address: string, roles: TaxSummaryRoles): SplitRole {
  if (roles.taxVaults.includes(address)) return "tax";
  if (roles.studioOps.includes(address)) return "studio";
  return "contractor";
}

/** One row per funded invoice. Draft invoices (nothing funded) are skipped. */
export function taxSummaryRow(e: TaxSummaryEntry, roles: TaxSummaryRoles): TaxSummaryRow | null {
  const inv = e.invoice;
  const funded = BigInt(inv.funded_amount || "0");
  if (funded <= 0n) return null;
  const released = BigInt(inv.released_amount || "0");
  const refunded = BigInt(inv.refunded_amount || "0");
  const billed = BigInt(inv.locked_pay_usd_e7 || "0");
  const routed = zero();
  const routedUsd = zero();
  let receiptGap = 0n;
  for (const r of e.receipts) {
    let sum = 0n;
    for (const p of r.payouts) {
      const amount = BigInt(p.amount);
      const role = classifyRecipient(p.recipient, roles);
      routed[role] += amount;
      routedUsd[role] += (amount * billed) / funded;
      sum += amount;
    }
    receiptGap += abs(BigInt(r.payout_amount) - sum);
  }
  const routedTotal = routed.contractor + routed.tax + routed.studio;
  const held = funded - released - refunded;
  return {
    invoiceId: inv.id,
    status: inv.status,
    asset: inv.pay_symbol,
    billedUsdE7: billed,
    settledStroops: funded,
    routed,
    routedUsdE7: routedUsd,
    heldStroops: held,
    refundedStroops: refunded,
    // `funded - routed - held - refunded` reduces to `released - routed`.
    // Also counts receipts whose split payouts do not add up to the
    // milestone payout, and over-release (negative escrow balance).
    strandedStroops: abs(released - routedTotal) + receiptGap + (held < 0n ? -held : 0n),
  };
}

export function taxSplitSummary(entries: TaxSummaryEntry[], roles: TaxSummaryRoles): TaxSplitSummary {
  const rows = entries
    .map((e) => taxSummaryRow(e, roles))
    .filter((r): r is TaxSummaryRow => r !== null)
    .sort((a, b) => Number(BigInt(a.invoiceId) - BigInt(b.invoiceId)));
  const byAsset = new Map<string, AssetTaxTotals>();
  const routedUsdE7 = zero();
  let billedUsdE7 = 0n;
  let strandedStroops = 0n;
  for (const r of rows) {
    const a =
      byAsset.get(r.asset) ??
      ({
        asset: r.asset,
        invoices: 0,
        billedUsdE7: 0n,
        settledStroops: 0n,
        routed: zero(),
        routedUsdE7: zero(),
        heldStroops: 0n,
        refundedStroops: 0n,
        strandedStroops: 0n,
      } satisfies AssetTaxTotals);
    a.invoices++;
    a.billedUsdE7 += r.billedUsdE7;
    a.settledStroops += r.settledStroops;
    a.heldStroops += r.heldStroops;
    a.refundedStroops += r.refundedStroops;
    a.strandedStroops += r.strandedStroops;
    for (const k of ["contractor", "tax", "studio"] as const) {
      a.routed[k] += r.routed[k];
      a.routedUsdE7[k] += r.routedUsdE7[k];
      routedUsdE7[k] += r.routedUsdE7[k];
    }
    byAsset.set(r.asset, a);
    billedUsdE7 += r.billedUsdE7;
    strandedStroops += r.strandedStroops;
  }
  return {
    invoices: rows.length,
    billedUsdE7,
    routedUsdE7,
    assets: [...byAsset.values()].sort((x, y) => x.asset.localeCompare(y.asset)),
    rows,
    strandedStroops,
    invariantHolds: strandedStroops === 0n,
  };
}

export const TAX_SUMMARY_COLUMNS = [
  "Scope",
  "InvoiceId",
  "Status",
  "SettlementAsset",
  "BilledUsd",
  "SettledStroops",
  "ContractorStroops",
  "TaxReserveStroops",
  "StudioOpsStroops",
  "HeldInEscrowStroops",
  "RefundedStroops",
  "StrandedStroops",
  "ContractorUsd",
  "TaxReserveUsd",
  "StudioOpsUsd",
] as const;

function line(scope: string, id: string, status: string, r: Omit<TaxSummaryRow, "invoiceId" | "status">): string {
  return [
    scope,
    id,
    status,
    r.asset,
    plainE7(r.billedUsdE7),
    r.settledStroops,
    r.routed.contractor,
    r.routed.tax,
    r.routed.studio,
    r.heldStroops,
    r.refundedStroops,
    r.strandedStroops,
    plainE7(r.routedUsdE7.contractor),
    plainE7(r.routedUsdE7.tax),
    plainE7(r.routedUsdE7.studio),
  ]
    .map((v) => csvCell(String(v)))
    .join(",");
}

/** One `Invoice` row per funded invoice, then one `Total` row per settlement asset. */
export function taxSummaryCsv(s: TaxSplitSummary): string {
  const lines = [
    TAX_SUMMARY_COLUMNS.join(","),
    ...s.rows.map((r) => line("Invoice", r.invoiceId, r.status, r)),
    ...s.assets.map((a) => line("Total", "", `${a.invoices} invoice${a.invoices === 1 ? "" : "s"}`, a)),
  ];
  return lines.join("\n") + "\n";
}
