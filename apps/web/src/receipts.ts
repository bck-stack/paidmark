import { bookkeepingCsv, invoicePayLink, invoiceReceiptLink, type BookkeepingEntry, type InvoiceReceipt } from "@paidmark/sdk/browser";
import type { BookEntry, InvoiceDetail } from "./api";
import { linkSecret } from "./clientLink";
import { sellerSiteOf } from "./sellerSite";

/** Saves `body` as a file through a temporary object URL. */
export const download = (name: string, mime: string, body: string): void => downloadBytes(name, mime, body);

export function downloadBytes(name: string, mime: string, body: string | Uint8Array): void {
  const url = URL.createObjectURL(new Blob([typeof body === "string" ? body : new Uint8Array(body)], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Shareable client checkout link on this origin; it names the website its creator has confirmed and carries this browser's secret for the client. */
export function payLink(invoiceId: number | string, creator?: string | null, named?: string | null): string {
  const secret = linkSecret(invoiceId);
  return invoicePayLink(window.location.origin, invoiceId, named ?? sellerSiteOf(creator)) + (secret ? `#k=${secret}` : "");
}

/** Shareable frozen receipt link (`/?receipt=<id>`) on this origin. */
export function receiptLink(invoiceId: number | string): string {
  return invoiceReceiptLink(window.location.origin, invoiceId);
}

/** Statuses that have a verifiable receipt (anything already funded). */
export const RECEIPT_STATUSES = new Set(["Funded", "PartiallyReleased", "Completed", "Refunded"]);

/** Milestone release tx hashes: recorded/relayed ones from the API plus this session's. */
export function releaseTxs(d: Pick<BookEntry, "txs">, session: Record<number, string> = {}): Record<number, string> {
  const out: Record<number, string> = {};
  for (const [k, v] of Object.entries(d.txs?.releases ?? {})) out[Number(k)] = v;
  return { ...out, ...session };
}

export function toReceipt(d: InvoiceDetail, escrowId: string, txByMilestone: Record<number, string>): InvoiceReceipt {
  const inv = d.invoice;
  return {
    invoiceId: inv.id,
    reference: inv.reference,
    escrowContractId: escrowId,
    muxedAddress: inv.muxedAddress,
    network: "Stellar Testnet (Protocol 30)",
    invoiceCurrency: inv.invoice_currency,
    invoiceAmountE7: inv.invoice_amount_e7,
    paySymbol: inv.pay_symbol,
    fundedAmount: inv.funded_amount,
    discountAmount: inv.discount_amount,
    lateFeeE7: inv.late_fee_e7,
    lockedFxRateE7: inv.locked_fx_rate_e7,
    lockedPayUsdE7: inv.locked_pay_usd_e7,
    fundedLedger: inv.funded_ledger,
    status: inv.status,
    fundingTxHash: d.txs?.funding ?? undefined,
    ...(inv.document ? { document: inv.document } : {}),
    milestones: d.receipts.map((r) => ({
      milestoneIndex: r.milestone_index,
      label: r.label,
      payoutAmount: r.payout_amount,
      payoutUsdE7: r.payout_usd_e7,
      releasedAt: Number(r.released_at),
      releasedLedger: r.released_ledger,
      txHash: txByMilestone[r.milestone_index],
      payouts: r.payouts.map((p) => ({ recipient: p.recipient, bps: p.bps, amount: p.amount })),
    })),
  };
}

export function toBookkeepingEntry(d: BookEntry, session: Record<number, string> = {}): BookkeepingEntry {
  return {
    invoice: d.invoice,
    receipts: d.receipts,
    fundingTxHash: d.txs?.funding ?? null,
    releaseTxHashes: releaseTxs(d, session),
  };
}

/** Bookkeeping CSV for already loaded invoice details. */
export function bookkeepingCsvFor(details: BookEntry[], session: Record<string, Record<number, string>> = {}): string {
  return bookkeepingCsv(details.map((d) => toBookkeepingEntry(d, session[d.invoice.id] ?? {})));
}

export const STATUS_LABEL: Record<string, string> = {
  Draft: "Awaiting Payment",
  Funded: "Funded",
  PartiallyReleased: "Partially Released",
  Completed: "Completed",
  Refunded: "Refunded",
};
