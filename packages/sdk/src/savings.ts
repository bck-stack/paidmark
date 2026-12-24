/**
 * What one invoice costs on each rail: an international bank wire, a
 * cross-border card, Wise, SEPA Instant (euro to euro) and Paidmark on
 * Stellar. The wire and Wise figures are the quotes for 2,500 USD to EUR in
 * Wise's public comparison data on 24 December 2026; the card figure is
 * published card pricing. Browser safe.
 *
 * All money math runs in 7-decimal fixed point (`bigint`), like the
 * contracts, so results are never NaN and never negative.
 */
import { BPS, E7, computePayAmount, toE7, type InvoiceCurrency } from "./fx.js";

export type RailId = "wire" | "card" | "wise" | "sepa" | "paidmark";

export interface RailBenchmark {
  id: RailId;
  name: string;
  settlement: string;
  /** Fixed fee per payment, USD. */
  fixedFeeUsd: string;
  /** Percentage processing fee, bps of the invoice value. */
  feeBps: number;
  /** FX spread or cross-border markup over the mid-market rate, bps. */
  fxMarkupBps: number;
  /** Network fee the payer pays, USD. */
  payerGasUsd: string;
  note: string;
}

export const RAIL_BENCHMARKS: Record<RailId, RailBenchmark> = {
  wire: {
    id: "wire",
    name: "International Bank Wire (SWIFT)",
    settlement: "1 to 5 business days",
    fixedFeeUsd: "5",
    feeBps: 0,
    fxMarkupBps: 295,
    payerGasUsd: "0",
    note: "$5 fee + 2.95% in the exchange rate (Chase, 2,500 USD to EUR, 24 December 2026)",
  },
  card: {
    id: "card",
    name: "Cross-Border Card / Processor",
    settlement: "2 to 7 business days",
    fixedFeeUsd: "0.30",
    feeBps: 290,
    fxMarkupBps: 150,
    payerGasUsd: "0",
    note: "2.9% + $0.30 processing + 1.5% cross-border FX markup (typical published card pricing)",
  },
  wise: {
    id: "wise",
    name: "Wise",
    settlement: "seconds to 2 days",
    fixedFeeUsd: "0",
    feeBps: 57,
    fxMarkupBps: 0,
    payerGasUsd: "0",
    note: "0.57% at the mid-market rate (Wise, 2,500 USD to EUR, 24 December 2026)",
  },
  sepa: {
    id: "sepa",
    name: "SEPA Instant",
    settlement: "10 seconds",
    fixedFeeUsd: "0",
    feeBps: 0,
    fxMarkupBps: 0,
    payerGasUsd: "0",
    note: "Euro account to euro account. By EU law it may not cost more than an ordinary euro transfer, which many banks give free",
  },
  paidmark: {
    id: "paidmark",
    name: "Paidmark on Stellar Protocol 30",
    settlement: "~5 seconds",
    fixedFeeUsd: "0",
    feeBps: 0,
    fxMarkupBps: 0,
    payerGasUsd: "0",
    note: "$0.00 payer gas (FeeBumpTransaction sponsor), 0% protocol FX markup at the live Reflector mid-market rate (excludes third-party fiat on/off-ramp fees)",
  },
};

/**
 * Typical third-party fiat on/off-ramp cost (card or bank to USDC and back),
 * shown inside the Paidmark comparison card. Paidmark does not charge it.
 */
export const THIRD_PARTY_RAMP_FEE = { minBps: 50, maxBps: 150, label: "Third-party fiat on/off-ramp (~0.5% to 1.5%)" } as const;

export interface RailCost {
  id: RailId;
  name: string;
  settlement: string;
  /** Invoice value at the mid-market rate, USD. */
  grossUsd: number;
  feeUsd: number;
  fxCostUsd: number;
  payerGasUsd: number;
  /** Fees plus FX cost, capped at the invoice value. */
  totalCostUsd: number;
  /** What the freelancer keeps, USD. */
  netUsd: number;
  /** What the freelancer keeps, in the invoice currency at the mid-market rate. */
  netInvoiceCurrency: number;
  /** Total cost as a percentage of the invoice value. */
  costPct: number;
}

export interface RailSavingsInput {
  currency: InvoiceCurrency;
  /** Invoice amount in `currency`, such as `"2500"`, `"2,500.50"` or `2500`. */
  amount: string | number;
  /** Real EUR/USD from the Reflector fiat feed, 7 decimals (`FxHealthJson.eur_usd_e7`). */
  eurUsdE7: string | number | bigint;
  /** Reflector USDC price in USD, 7 decimals. Used to price USD invoices in XLM like the fx-guard does. Defaults to $1. */
  usdcUsdE7?: string | number | bigint;
  /** Reflector XLM price in USD, 7 decimals. Without it there is no XLM preview. */
  xlmUsdE7?: string | number | bigint;
}

export interface RailSavings {
  /** False when the amount or the EUR rate is missing, zero, negative or not a number; every figure is then 0. */
  valid: boolean;
  currency: InvoiceCurrency;
  amount: number;
  invoiceUsd: number;
  /** USD per EUR used for the comparison (1 for USD invoices). */
  midMarketUsdPerUnit: number;
  rails: Record<RailId, RailCost>;
  keepMoreVsWireUsd: number;
  keepMoreVsCardUsd: number;
  /** Savings against the cheaper of wire and card (the conservative headline). */
  keepMoreUsd: number;
  cheapestAlternative: "wire" | "card";
  /** XLM the client sends at the live Reflector rate, rounded up to the next stroop like `quote_settlement`. */
  xlmPreviewStroops: string | null;
  /** XLM per invoice currency unit, 7 decimals. */
  xlmPerUnitE7: string | null;
  /** USDC the client sends at the live Reflector rate, rounded up like `quote_settlement` (the default rail). */
  usdcPreviewStroops: string | null;
  /** USDC per invoice currency unit, 7 decimals. */
  usdcPerUnitE7: string | null;
  /** Third-party on/off-ramp cost range on top of the Paidmark rail, USD (not charged by Paidmark). */
  rampFeeUsd: { min: number; max: number };
}

function e7(v: string | number | bigint | undefined): bigint | null {
  if (v === undefined || v === null) return null;
  try {
    const n = typeof v === "bigint" ? v : typeof v === "number" ? (Number.isFinite(v) ? BigInt(Math.trunc(v)) : null) : /^\d+$/.test(v.trim()) ? BigInt(v.trim()) : null;
    return n !== null && n > 0n ? n : null;
  } catch {
    return null;
  }
}

function parseAmountE7(v: string | number): bigint | null {
  try {
    if (typeof v === "number" && !Number.isFinite(v)) return null;
    const s = typeof v === "number" ? v.toFixed(7) : v.replace(/[,_\s]/g, "");
    if (!/^\d+(\.\d+)?$/.test(s)) return null;
    const n = toE7(s);
    return n > 0n ? n : null;
  } catch {
    return null;
  }
}

/** 7-decimal USD to a number rounded half up to cents. */
function cents(v: bigint): number {
  const n = v < 0n ? 0n : v;
  return Number((n + 50_000n) / 100_000n) / 100;
}

function rail(b: RailBenchmark, grossE7: bigint, unitUsdE7: bigint): RailCost & { netE7: bigint } {
  const gross = grossE7 > 0n ? grossE7 : 0n;
  const fixed = gross > 0n ? toE7(b.fixedFeeUsd) : 0n;
  const gas = gross > 0n ? toE7(b.payerGasUsd) : 0n;
  const fee = fixed + (gross * BigInt(b.feeBps)) / BPS;
  const fx = (gross * BigInt(b.fxMarkupBps)) / BPS;
  const total = fee + fx + gas > gross ? gross : fee + fx + gas;
  const net = gross - total;
  const netUnit = unitUsdE7 > 0n ? (net * E7) / unitUsdE7 : 0n;
  return {
    id: b.id,
    name: b.name,
    settlement: b.settlement,
    grossUsd: cents(gross),
    feeUsd: cents(fee > gross ? gross : fee),
    fxCostUsd: cents(fx),
    payerGasUsd: cents(gas),
    totalCostUsd: cents(total),
    netUsd: cents(net),
    netInvoiceCurrency: cents(netUnit),
    costPct: gross > 0n ? Number((total * 1_000_000n) / gross) / 10_000 : 0,
    netE7: net,
  };
}

function strip({ netE7: _net, ...r }: RailCost & { netE7: bigint }): RailCost {
  return r;
}

/**
 * Compares what a freelancer keeps from one invoice on each rail. EUR
 * invoices are valued at the real EUR/USD mid-market rate (Reflector fiat feed); the wire and
 * card spreads are charged on top of that, Paidmark charges none.
 */
export function calculateRailSavings(input: RailSavingsInput): RailSavings {
  const amountE7 = parseAmountE7(input.amount);
  const unitUsdE7 = input.currency === "EUR" ? e7(input.eurUsdE7) : E7;
  const valid = amountE7 !== null && unitUsdE7 !== null;
  const unit = unitUsdE7 ?? 0n;
  const grossE7 = valid ? (amountE7 * unit) / E7 : 0n;
  const wire = rail(RAIL_BENCHMARKS.wire, grossE7, unit);
  const card = rail(RAIL_BENCHMARKS.card, grossE7, unit);
  const paidmark = rail(RAIL_BENCHMARKS.paidmark, grossE7, unit);
  const rails = {
    wire: strip(wire),
    card: strip(card),
    wise: strip(rail(RAIL_BENCHMARKS.wise, grossE7, unit)),
    sepa: strip(rail(RAIL_BENCHMARKS.sepa, grossE7, unit)),
    paidmark: strip(paidmark),
  };
  const keepMoreVsWireUsd = cents(paidmark.netE7 - wire.netE7);
  const keepMoreVsCardUsd = cents(paidmark.netE7 - card.netE7);
  const cheapestAlternative = card.netE7 >= wire.netE7 ? "card" : "wire";

  let xlmPreviewStroops: string | null = null;
  let xlmPerUnitE7: string | null = null;
  const xlm = e7(input.xlmUsdE7);
  const priceE7 = input.currency === "EUR" ? unitUsdE7 : (e7(input.usdcUsdE7) ?? E7);
  if (valid && xlm !== null && priceE7 !== null) {
    xlmPreviewStroops = computePayAmount(amountE7, priceE7, xlm).toString();
    xlmPerUnitE7 = ((priceE7 * E7) / xlm).toString();
  }

  let usdcPreviewStroops: string | null = null;
  let usdcPerUnitE7: string | null = null;
  const usdc = e7(input.usdcUsdE7) ?? E7;
  if (valid && priceE7 !== null) {
    usdcPreviewStroops = computePayAmount(amountE7, priceE7, usdc).toString();
    usdcPerUnitE7 = ((priceE7 * E7) / usdc).toString();
  }

  return {
    valid,
    currency: input.currency,
    amount: valid ? Number(amountE7) / 1e7 : 0,
    invoiceUsd: cents(grossE7),
    midMarketUsdPerUnit: unit > 0n ? Number(unit) / 1e7 : 0,
    rails,
    keepMoreVsWireUsd,
    keepMoreVsCardUsd,
    keepMoreUsd: Math.min(keepMoreVsWireUsd, keepMoreVsCardUsd),
    cheapestAlternative,
    xlmPreviewStroops,
    xlmPerUnitE7,
    usdcPreviewStroops,
    usdcPerUnitE7,
    rampFeeUsd: {
      min: cents((grossE7 * BigInt(THIRD_PARTY_RAMP_FEE.minBps)) / BPS),
      max: cents((grossE7 * BigInt(THIRD_PARTY_RAMP_FEE.maxBps)) / BPS),
    },
  };
}
