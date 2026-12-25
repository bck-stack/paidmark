/**
 * Accounting exports: bookkeeping ledger CSV across invoices, payroll batch
 * CSV, and shareable client checkout links. Browser safe (no Node or Stellar
 * SDK imports).
 */
import { csvCell, fromE7, symbolToCurrency } from "./fx.js";

/** Column order of the bookkeeping CSV. */
export const BOOKKEEPING_COLUMNS = [
  "Date",
  "InvoiceId",
  "Reference",
  "Status",
  "Currency",
  "InvoiceAmount",
  "SettlementAsset",
  "LockedFxRate",
  "FundedStroops",
  "ReleasedStroops",
  "DiscountStroops",
  "LateFee",
  "MuxedAddress",
  "TxHash",
] as const;

/** Invoice fields the bookkeeping export reads (a subset of `InvoiceJson`). */
export interface BookkeepingInvoice {
  id: string;
  reference: string;
  status: string;
  invoice_currency: string;
  invoice_amount_e7: string;
  pay_symbol: string;
  locked_fx_rate_e7: string;
  funded_amount: string;
  refunded_amount?: string;
  discount_amount?: string;
  late_fee_e7?: string;
  funded_at: string;
  muxedAddress: string;
}

export interface BookkeepingReceipt {
  milestone_index: number;
  label: string;
  payout_amount: string;
  released_at: string;
}

export interface BookkeepingEntry {
  invoice: BookkeepingInvoice;
  receipts: BookkeepingReceipt[];
  fundingTxHash?: string | null;
  releaseTxHashes?: Record<number, string>;
}

/** 7-decimal amount without thousands separators, for spreadsheet import. */
export function plainE7(v: string | number | bigint, digits = 7): string {
  return fromE7(v, digits).replace(/,/g, "");
}

/** Unix seconds to `YYYY-MM-DDTHH:mm:ssZ`; empty for 0 or invalid input. */
export function isoSeconds(ts: string | number): string {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "";
  return new Date(n * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * One row per funding event and one per milestone release, for every
 * invoice that has been funded. `FundedStroops` sums to the total funded and
 * `ReleasedStroops` sums to the total paid out.
 */
export function bookkeepingRows(entries: BookkeepingEntry[]): string[][] {
  const rows: string[][] = [];
  for (const e of entries) {
    const inv = e.invoice;
    if (BigInt(inv.funded_amount || "0") <= 0n) continue;
    const currency = symbolToCurrency(inv.invoice_currency) ?? inv.invoice_currency;
    const base = (date: string, reference: string, status: string, funded: string, released: string, tx: string, discount = "0", lateFee = "0"): string[] => [
      date,
      inv.id,
      reference,
      status,
      currency,
      plainE7(inv.invoice_amount_e7, 2),
      inv.pay_symbol,
      plainE7(inv.locked_fx_rate_e7),
      funded,
      released,
      discount,
      plainE7(lateFee, 2),
      inv.muxedAddress,
      tx,
    ];
    rows.push(base(isoSeconds(inv.funded_at), inv.reference, "Funded", inv.funded_amount, "0", e.fundingTxHash ?? "", inv.discount_amount, inv.late_fee_e7));
    const receipts = [...e.receipts].sort((a, b) => a.milestone_index - b.milestone_index);
    for (const r of receipts) {
      rows.push(
        base(
          isoSeconds(r.released_at),
          `${inv.reference} [m${r.milestone_index} ${r.label}]`,
          "Released",
          "0",
          r.payout_amount,
          e.releaseTxHashes?.[r.milestone_index] ?? "",
        ),
      );
    }
    if (inv.refunded_amount && BigInt(inv.refunded_amount) > 0n) {
      rows.push(base("", `${inv.reference} [refund]`, "Refunded", "0", "0", ""));
    }
  }
  return rows;
}

export function bookkeepingCsv(entries: BookkeepingEntry[]): string {
  const lines = [BOOKKEEPING_COLUMNS.join(","), ...bookkeepingRows(entries).map((r) => r.map(csvCell).join(","))];
  return lines.join("\n") + "\n";
}

/** Shareable verified receipt link (`/?receipt=<id>`) for a funded invoice. */
export function invoiceReceiptLink(origin: string, invoiceId: number | string): string {
  return invoicePayLink(origin, invoiceId).replace("/?invoice=", "/?receipt=");
}

/** Shareable client checkout link for an invoice. */
export function invoicePayLink(origin: string, invoiceId: number | string, sellerDomain?: string | null): string {
  const id = String(invoiceId);
  if (!/^\d+$/.test(id)) throw new Error("invoice id must be a positive integer");
  return `${origin.replace(/\/+$/, "")}/?invoice=${id}${sellerDomain ? `&from=${encodeURIComponent(sellerDomain)}` : ""}`;
}

/** Parses `?invoice=<id>` (or `?receipt=<id>`, `?id=<id>` with `key`) from a URL search string; null when absent or invalid. */
export function parseInvoiceParam(search: string, key: "invoice" | "receipt" | "id" = "invoice"): number | null {
  const raw = new URLSearchParams(search).get(key);
  if (raw === null || !/^\d{1,10}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= 2 ** 32 ? n : null;
}

export const BATCH_COLUMNS = [
  "InvoiceId",
  "Contractor",
  "Reference",
  "Currency",
  "InvoiceAmount",
  "SettlementAsset",
  "QuotedStroops",
  "ContractorBps",
  "TaxReserveBps",
  "MuxedAddress",
  "PayLink",
  "TxHash",
] as const;

export interface BatchInvoiceRow {
  invoiceId: number;
  contractor: string;
  reference: string;
  currency: string;
  amount: string;
  paySymbol: string;
  quotedStroops: string;
  contractorBps: number;
  taxReserveBps: number;
  muxedAddress: string;
  payLink: string;
  txHash: string;
}

export function batchCsv(rows: BatchInvoiceRow[]): string {
  const lines = [
    BATCH_COLUMNS.join(","),
    ...rows.map((r) =>
      [
        r.invoiceId,
        r.contractor,
        r.reference,
        r.currency,
        r.amount,
        r.paySymbol,
        r.quotedStroops,
        r.contractorBps,
        r.taxReserveBps,
        r.muxedAddress,
        r.payLink,
        r.txHash,
      ]
        .map(csvCell)
        .join(","),
    ),
  ];
  return lines.join("\n") + "\n";
}
