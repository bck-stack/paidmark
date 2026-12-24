/**
 * Canonical JSON and SHA-256 fingerprints for receipts, live stats and
 * heartbeat runs. Browser safe: the web app recomputes every fingerprint
 * with `crypto.subtle.digest("SHA-256", ...)`, so a receipt or a stats
 * snapshot can be checked without trusting the server that served it.
 *
 * Canonical JSON: object keys sorted by UTF-16 code unit, no whitespace,
 * `undefined` members dropped, `bigint` written as a decimal string, and
 * non-finite numbers rejected. Arrays keep their order.
 */
import { bytesToHex, sha256, utf8 } from "./bytes.js";
import { encodeMuxedContractLocal } from "./muxed-core.js";

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "bigint":
      return JSON.stringify(value.toString());
    case "number":
      if (!Number.isFinite(value)) throw new Error("canonicalJson: non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
    }
    default:
      throw new Error(`canonicalJson: unsupported ${typeof value}`);
  }
}

/** Lowercase hex SHA-256 of a UTF-8 string. */
export async function sha256Hex(text: string): Promise<string> {
  return bytesToHex(await sha256(utf8(text)));
}

/** SHA-256 of the canonical JSON of `value`. */
export function fingerprintOf(value: unknown): Promise<string> {
  return sha256Hex(canonicalJson(value));
}

/* ------------------------------------------------------------ */
/* Receipts                                                     */
/* ------------------------------------------------------------ */

export const RECEIPT_FINGERPRINT_VERSION = "paidmark-receipt-v1";

/** On-chain invoice fields covered by the receipt fingerprint (a subset of `InvoiceJson`). */
export interface ReceiptSourceInvoice {
  id: string;
  reference: string;
  status: string;
  payer: string | null;
  invoice_currency: string;
  invoice_amount_e7: string;
  pay_token: string;
  pay_symbol: string;
  locked_fx_rate_e7: string;
  locked_pay_usd_e7: string;
  funded_amount: string;
  released_amount: string;
  refunded_amount?: string;
  discount_amount?: string;
  late_fee_e7?: string;
  funded_at: string;
  funded_ledger: number;
  funding_method: string;
  milestones: { label: string; bps: number }[];
  released: boolean[];
  splits: { recipient: string; bps: number }[];
  muxedAddress?: string;
}

export interface ReceiptSourceMilestone {
  milestone_index: number;
  label: string;
  payout_amount: string;
  payout_usd_e7: string;
  locked_fx_rate_e7: string;
  payouts: { recipient: string; bps: number; amount: string }[];
  released_at: string;
  released_ledger: number;
}

export interface CanonicalReceipt {
  version: typeof RECEIPT_FINGERPRINT_VERSION;
  network: string;
  escrowContractId: string;
  invoiceId: string;
  muxedAddress: string;
  reference: string;
  status: string;
  payer: string | null;
  invoiceCurrency: string;
  invoiceAmountE7: string;
  payToken: string;
  paySymbol: string;
  lockedFxRateE7: string;
  lockedPayUsdE7: string;
  fundedStroops: string;
  releasedStroops: string;
  refundedStroops: string;
  discountStroops: string;
  lateFeeE7: string;
  fundedAt: string;
  fundedLedger: number;
  fundingMethod: string;
  splits: { recipient: string; bps: number }[];
  milestones: {
    index: number;
    label: string;
    bps: number;
    released: boolean;
    receipt: {
      payoutStroops: string;
      payoutUsdE7: string;
      lockedFxRateE7: string;
      releasedAt: string;
      releasedLedger: number;
      payouts: { recipient: string; bps: number; amount: string }[];
    } | null;
  }[];
}

/**
 * Builds the canonical receipt from on-chain `get_invoice` and
 * `get_receipts` data. The `W...` address is derived locally from the
 * escrow id and invoice id; a supplied `muxedAddress` that differs throws.
 */
export function canonicalReceipt(
  invoice: ReceiptSourceInvoice,
  receipts: ReceiptSourceMilestone[],
  escrowContractId: string,
  network = "stellar-testnet",
): CanonicalReceipt {
  const muxedAddress = encodeMuxedContractLocal(escrowContractId, invoice.id);
  if (invoice.muxedAddress !== undefined && invoice.muxedAddress !== muxedAddress) {
    throw new Error(`invoice ${invoice.id}: W... address does not match escrow ${escrowContractId}`);
  }
  const byIndex = new Map(receipts.map((r) => [r.milestone_index, r]));
  return {
    version: RECEIPT_FINGERPRINT_VERSION,
    network,
    escrowContractId,
    invoiceId: String(invoice.id),
    muxedAddress,
    reference: invoice.reference,
    status: invoice.status,
    payer: invoice.payer ?? null,
    invoiceCurrency: invoice.invoice_currency,
    invoiceAmountE7: String(invoice.invoice_amount_e7),
    payToken: invoice.pay_token,
    paySymbol: invoice.pay_symbol,
    lockedFxRateE7: String(invoice.locked_fx_rate_e7),
    lockedPayUsdE7: String(invoice.locked_pay_usd_e7),
    fundedStroops: String(invoice.funded_amount),
    releasedStroops: String(invoice.released_amount),
    refundedStroops: String(invoice.refunded_amount ?? "0"),
    discountStroops: String(invoice.discount_amount ?? "0"),
    lateFeeE7: String(invoice.late_fee_e7 ?? "0"),
    fundedAt: String(invoice.funded_at),
    fundedLedger: Number(invoice.funded_ledger),
    fundingMethod: invoice.funding_method,
    splits: invoice.splits.map((s) => ({ recipient: s.recipient, bps: Number(s.bps) })),
    milestones: invoice.milestones.map((m, index) => {
      const r = byIndex.get(index);
      return {
        index,
        label: m.label,
        bps: Number(m.bps),
        released: invoice.released[index] === true,
        receipt: r
          ? {
              payoutStroops: String(r.payout_amount),
              payoutUsdE7: String(r.payout_usd_e7),
              lockedFxRateE7: String(r.locked_fx_rate_e7),
              releasedAt: String(r.released_at),
              releasedLedger: Number(r.released_ledger),
              payouts: r.payouts.map((p) => ({ recipient: p.recipient, bps: Number(p.bps), amount: String(p.amount) })),
            }
          : null,
      };
    }),
  };
}

export function receiptFingerprint(r: CanonicalReceipt): Promise<string> {
  return fingerprintOf(r);
}

export async function verifyReceiptFingerprint(r: CanonicalReceipt, expectedHex: string): Promise<boolean> {
  return (await receiptFingerprint(r)) === expectedHex.toLowerCase();
}

/* ------------------------------------------------------------ */
/* Live heartbeat runs and stats                                */
/* ------------------------------------------------------------ */

export const HEARTBEAT_VERSION = "paidmark-heartbeat-v2";
export const STATS_VERSION = "paidmark-stats-v2";

export interface HeartbeatCheck {
  id: string;
  name: string;
  pass: boolean;
  value: string;
  ms: number;
}

/**
 * Oracle prices read through `paidmark-fx-guard.health`: Reflector crypto
 * XLM and USDC, the real EUR/USD rate of the Reflector fiat feed, and the
 * RedStone second source for XLM and USDC (`"0"` when it has no price).
 * `chainlink_eur_usd_e7` is absent from runs recorded before the EUR check.
 */
export interface ReflectorSnapshot {
  eur_usd_e7: string;
  usdc_usd_e7: string;
  xlm_usd_e7: string;
  oldest_timestamp: string;
  usdc_depeg_healthy: boolean;
  stale: boolean;
  redstone_xlm_usd_e7: string;
  redstone_usdc_usd_e7: string;
  chainlink_eur_usd_e7?: string;
  diverged: boolean;
}

/** One read-only live Testnet verification run (0 XLM spent). */
export interface HeartbeatRun {
  version: typeof HEARTBEAT_VERSION;
  run: number;
  source: "script" | "api";
  network: string;
  startedAt: string;
  ledger: number;
  protocolVersion: number;
  elapsedMs: number;
  xlmSpent: "0";
  pass: boolean;
  passed: number;
  total: number;
  reflector: ReflectorSnapshot | null;
  reflectorFingerprint: string | null;
  escrowStats: Record<string, unknown> | null;
  invoices: { id: number; status: string | null; expected: string[] }[];
  passkey: { method: string; contractId: string; verified: boolean; cpuInstructions: number; challengeHex: string } | null;
  checks: HeartbeatCheck[];
  /** SHA-256 of the canonical JSON of this run without `fingerprint`. */
  fingerprint: string;
}

export function heartbeatFingerprint(run: Omit<HeartbeatRun, "fingerprint"> & { fingerprint?: string }): Promise<string> {
  const { fingerprint: _ignored, ...rest } = run;
  return fingerprintOf(rest);
}

/** True when the run's stored fingerprint matches its content. */
export async function verifyHeartbeatRun(run: HeartbeatRun): Promise<boolean> {
  return typeof run.fingerprint === "string" && (await heartbeatFingerprint(run)) === run.fingerprint;
}

export function reflectorFingerprint(r: ReflectorSnapshot): Promise<string> {
  return fingerprintOf({
    eur_usd_e7: r.eur_usd_e7,
    usdc_usd_e7: r.usdc_usd_e7,
    xlm_usd_e7: r.xlm_usd_e7,
    oldest_timestamp: r.oldest_timestamp,
    usdc_depeg_healthy: r.usdc_depeg_healthy,
    stale: r.stale,
    redstone_xlm_usd_e7: r.redstone_xlm_usd_e7,
    redstone_usdc_usd_e7: r.redstone_usdc_usd_e7,
    ...(r.chainlink_eur_usd_e7 === undefined ? {} : { chainlink_eur_usd_e7: r.chainlink_eur_usd_e7 }),
    diverged: r.diverged,
  });
}
