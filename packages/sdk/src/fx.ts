/**
 * 7-decimal fixed-point helpers mirroring the on-chain math in
 * `paidmark-types::fx`. All arithmetic uses `bigint`; floats are only used
 * for display.
 */

export const E7 = 10_000_000n;
export const BPS = 10_000n;
export const DEFAULT_SLIPPAGE_BPS = 150;

export type InvoiceCurrency = "EUR" | "USD";
/** Settlement assets of an invoice. */
export const PAY_SYMBOLS = ["USDC", "EURC", "XLM"] as const;
export type PaySymbol = (typeof PAY_SYMBOLS)[number];

/** EURC settles euro invoices one to one, without an exchange rate. The contract prices no other currency in it. */
export function payProblem(currency: InvoiceCurrency, pay: PaySymbol): string | null {
  return pay === "EURC" && currency !== "EUR" ? "EURC settles invoices in EUR; choose USDC or XLM for one in USD" : null;
}

/**
 * Oracle ticker used to price each invoice currency: `EUR` is the real
 * EUR/USD rate of the Reflector fiat FX feed (not the EURC token price),
 * `USDC` comes from the Reflector crypto feed.
 */
export const CURRENCY_SYMBOL: Record<InvoiceCurrency, "EUR" | "USDC"> = { EUR: "EUR", USD: "USDC" };

export function currencyToSymbol(c: InvoiceCurrency): "EUR" | "USDC" {
  return CURRENCY_SYMBOL[c];
}

/** `EURC` is the legacy ticker of invoices created before the fiat feed. */
export function symbolToCurrency(s: string): InvoiceCurrency | null {
  if (s === "EUR" || s === "EURC") return "EUR";
  if (s === "USDC") return "USD";
  return null;
}

/** Parses a decimal string like `"250.5"` into 7-decimal units. */
export function toE7(value: string | number): bigint {
  const s = typeof value === "number" ? value.toFixed(7) : value.trim();
  const m = /^(-)?(\d+)(?:\.(\d{0,7})\d*)?$/.exec(s);
  if (!m) throw new Error(`invalid decimal amount: ${value}`);
  const whole = BigInt(m[2]!);
  const frac = BigInt((m[3] ?? "").padEnd(7, "0"));
  const v = whole * E7 + frac;
  return m[1] ? -v : v;
}

/** Formats 7-decimal units with `digits` fraction digits (truncating). */
export function fromE7(v: bigint | string | number, digits = 7): string {
  const n = BigInt(v);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const whole = abs / E7;
  const frac = (abs % E7).toString().padStart(7, "0").slice(0, Math.max(0, Math.min(7, digits)));
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}${grouped}${digits > 0 ? "." + frac : ""}`;
}

export function formatUsdE7(v: bigint | string | number, digits = 4): string {
  return `$${fromE7(v, digits)}`;
}

export function formatAsset(v: bigint | string | number, symbol: string, digits = 4): string {
  return `${fromE7(v, digits)} ${symbol}`;
}

export function ceilDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n || a < 0n) throw new Error("ceilDiv expects a >= 0 and b > 0");
  return (a + b - 1n) / b;
}

/** Off-chain mirror of `compute_pay_amount`: rounds up to the next stroop. */
export function computePayAmount(invoiceAmountE7: bigint, invoicePriceE7: bigint, payPriceE7: bigint): bigint {
  if (invoiceAmountE7 <= 0n) throw new Error("amount must be positive");
  if (invoicePriceE7 <= 0n || payPriceE7 <= 0n) throw new Error("prices must be positive");
  return ceilDiv(invoiceAmountE7 * invoicePriceE7, payPriceE7);
}

/** Off-chain mirror of `normalize_price_e7`. */
export function normalizePriceE7(price: bigint, decimals: number): bigint {
  if (decimals >= 7) return price / 10n ** BigInt(decimals - 7);
  return price * 10n ** BigInt(7 - decimals);
}

/** True when `live` is within `maxBps` of `quoted`. */
export function withinSlippage(quoted: bigint, live: bigint, maxBps: number): boolean {
  const diff = live >= quoted ? live - quoted : quoted - live;
  return diff * BPS <= quoted * BigInt(maxBps);
}

export function slippageBps(quoted: bigint, live: bigint): number {
  if (quoted <= 0n) return 0;
  const diff = live >= quoted ? live - quoted : quoted - live;
  return Number((diff * BPS) / quoted);
}

export function isPegHealthy(usdE7: bigint, toleranceBps = 200): boolean {
  const tol = (E7 * BigInt(toleranceBps)) / BPS;
  const diff = usdE7 >= E7 ? usdE7 - E7 : E7 - usdE7;
  return diff <= tol;
}

export function bpsShare(amount: bigint, bps: number): bigint {
  return (amount * BigInt(bps)) / BPS;
}

/** Off-chain mirror of the on-chain split: last recipient takes the remainder. */
export function splitAmount(amount: bigint, bpsList: number[]): bigint[] {
  if (bpsList.length === 0) return [];
  const out: bigint[] = [];
  let distributed = 0n;
  bpsList.forEach((bps, i) => {
    const share = i === bpsList.length - 1 ? amount - distributed : bpsShare(amount, bps);
    distributed += share;
    out.push(share);
  });
  return out;
}

/** Milestone payouts: the last milestone takes the exact remainder. */
export function milestonePayouts(funded: bigint, bpsList: number[]): bigint[] {
  return splitAmount(funded, bpsList);
}

export function validateBps(bpsList: number[], max = 5): string | null {
  if (bpsList.length === 0 || bpsList.length > max) return `between 1 and ${max} entries required`;
  if (bpsList.some((b) => !Number.isInteger(b) || b <= 0)) return "each share must be a positive whole number of bps";
  const sum = bpsList.reduce((a, b) => a + b, 0);
  if (sum !== 10_000) return `shares must sum to 10,000 bps (got ${sum})`;
  return null;
}

export interface ReceiptPayout {
  recipient: string;
  bps: number;
  amount: string;
}

export interface ReceiptMilestone {
  milestoneIndex: number;
  label: string;
  payoutAmount: string;
  payoutUsdE7: string;
  releasedAt: number;
  releasedLedger: number;
  txHash?: string;
  payouts: ReceiptPayout[];
}

export interface InvoiceReceipt {
  invoiceId: string;
  reference: string;
  escrowContractId: string;
  muxedAddress: string;
  network: string;
  invoiceCurrency: string;
  invoiceAmountE7: string;
  paySymbol: string;
  fundedAmount: string;
  /** Early payment discount that went back to the payer. */
  discountAmount?: string;
  /** Late fee in the invoice currency. */
  lateFeeE7?: string;
  lockedFxRateE7: string;
  lockedPayUsdE7: string;
  fundedLedger: number;
  status: string;
  fundingTxHash?: string;
  /** SHA-256 of the seller's own invoice document, when the payment page was made from one. */
  document?: string;
  milestones: ReceiptMilestone[];
}

export function receiptToJson(r: InvoiceReceipt): string {
  return JSON.stringify(r, null, 2);
}

/** Quotes a CSV cell when it contains a comma, quote or newline. */
export function csvCell(v: string | number): string {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** One CSV row per split payout, ready for accounting import. */
export function receiptToCsv(r: InvoiceReceipt): string {
  const header = [
    "invoice_id",
    "reference",
    "muxed_address",
    "invoice_currency",
    "invoice_amount",
    "pay_symbol",
    "locked_fx_rate",
    "milestone_index",
    "milestone_label",
    "milestone_payout",
    "recipient",
    "bps",
    "amount",
    "released_ledger",
    "tx_hash",
  ];
  const rows: string[] = [header.join(",")];
  for (const m of r.milestones) {
    for (const p of m.payouts) {
      rows.push(
        [
          r.invoiceId,
          r.reference,
          r.muxedAddress,
          r.invoiceCurrency,
          fromE7(r.invoiceAmountE7),
          r.paySymbol,
          fromE7(r.lockedFxRateE7),
          m.milestoneIndex,
          m.label,
          fromE7(m.payoutAmount),
          p.recipient,
          p.bps,
          fromE7(p.amount),
          m.releasedLedger,
          m.txHash ?? "",
        ]
          .map(csvCell)
          .join(","),
      );
    }
  }
  return rows.join("\n") + "\n";
}
