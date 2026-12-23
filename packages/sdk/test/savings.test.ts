import { describe, expect, it } from "vitest";
import { RAIL_BENCHMARKS, calculateRailSavings, computePayAmount, toE7, type RailSavings } from "../src/index.js";

const EURC = "10702000"; // $1.0702
const XLM = "1113000"; // $0.1113
const USDC = "9998000"; // $0.9998

function numbers(v: unknown, out: number[] = []): number[] {
  if (typeof v === "number") out.push(v);
  else if (v && typeof v === "object") for (const x of Object.values(v)) numbers(x, out);
  return out;
}

function expectSane(s: RailSavings): void {
  for (const n of numbers(s)) {
    expect(Number.isFinite(n)).toBe(true);
    expect(n).toBeGreaterThanOrEqual(0);
  }
}

describe("calculateRailSavings", () => {
  it("prices a 2,500 EUR invoice on all three rails at the Reflector mid-market rate", () => {
    const s = calculateRailSavings({ currency: "EUR", amount: "2,500", eurUsdE7: EURC, xlmUsdE7: XLM });
    expect(s.valid).toBe(true);
    expect(s.invoiceUsd).toBe(2675.5);
    expect(s.rails.wire).toMatchObject({ feeUsd: 35, fxCostUsd: 93.64, totalCostUsd: 128.64, netUsd: 2546.86, settlement: "3 to 5 business days" });
    expect(s.rails.card).toMatchObject({ feeUsd: 77.89, fxCostUsd: 40.13, totalCostUsd: 118.02, netUsd: 2557.48, settlement: "2 to 7 business days" });
    expect(s.rails.paidmark).toMatchObject({ feeUsd: 0, fxCostUsd: 0, payerGasUsd: 0, totalCostUsd: 0, netUsd: 2675.5, costPct: 0, settlement: "~5 seconds" });
    expect(s.rails.paidmark.netInvoiceCurrency).toBe(2500);
    expect(s.keepMoreVsWireUsd).toBe(128.64);
    expect(s.keepMoreVsCardUsd).toBe(118.02);
    expect(s.keepMoreUsd).toBe(118.02);
    expect(s.cheapestAlternative).toBe("card");
    expectSane(s);
  });

  it("previews the XLM the client sends exactly like fx-guard.quote_settlement (rounded up to the stroop)", () => {
    const s = calculateRailSavings({ currency: "EUR", amount: 2500, eurUsdE7: EURC, xlmUsdE7: XLM });
    const expected = computePayAmount(toE7("2500"), BigInt(EURC), BigInt(XLM));
    expect(s.xlmPreviewStroops).toBe(expected.toString());
    // The default rail: USDC at $1 when no USDC price is given, plus the ramp range.
    expect(s.usdcPreviewStroops).toBe(computePayAmount(toE7("2500"), BigInt(EURC), 10_000_000n).toString());
    expect(s.rampFeeUsd).toEqual({ min: 13.38, max: 40.13 });
    expect(Number(s.xlmPreviewStroops) / 1e7).toBeCloseTo((2500 * 1.0702) / 0.1113, 4);
    expect(Number(s.xlmPerUnitE7) / 1e7).toBeCloseTo(1.0702 / 0.1113, 6);
  });

  it("prices USD invoices at $1 for fees and through Reflector USDC for the XLM preview", () => {
    const s = calculateRailSavings({ currency: "USD", amount: "500", eurUsdE7: EURC, usdcUsdE7: USDC, xlmUsdE7: XLM });
    expect(s.invoiceUsd).toBe(500);
    expect(s.midMarketUsdPerUnit).toBe(1);
    expect(s.rails.wire.totalCostUsd).toBe(52.5);
    expect(s.rails.card.totalCostUsd).toBe(22.3);
    expect(s.rails.card.costPct).toBe(4.46);
    expect(s.keepMoreUsd).toBe(22.3);
    expect(s.xlmPreviewStroops).toBe(computePayAmount(toE7("500"), BigInt(USDC), BigInt(XLM)).toString());
    expectSane(s);
  });

  it("switches the headline to the wire when the wire is the cheaper legacy rail (10,000 USD)", () => {
    const s = calculateRailSavings({ currency: "USD", amount: "10000", eurUsdE7: EURC, xlmUsdE7: XLM });
    expect(s.rails.wire.totalCostUsd).toBe(385);
    expect(s.rails.card.totalCostUsd).toBe(440.3);
    expect(s.cheapestAlternative).toBe("wire");
    expect(s.keepMoreUsd).toBe(385);
    expect(s.rails.paidmark.netUsd).toBe(10000);
  });

  it.each([
    ["EUR", "500"],
    ["EUR", "10000"],
    ["USD", "2500"],
    ["USD", "0.01"],
    ["EUR", "999999.9999999"],
  ] as const)("keeps %s %s consistent: net = gross - cost, savings = paidmark net - legacy net", (currency, amount) => {
    const s = calculateRailSavings({ currency, amount, eurUsdE7: EURC, xlmUsdE7: XLM });
    expect(s.valid).toBe(true);
    for (const r of Object.values(s.rails)) {
      expect(Math.abs(r.grossUsd - r.totalCostUsd - r.netUsd)).toBeLessThanOrEqual(0.011);
      expect(r.totalCostUsd).toBeLessThanOrEqual(r.grossUsd);
    }
    expect(Math.abs(s.keepMoreVsWireUsd - (s.rails.paidmark.netUsd - s.rails.wire.netUsd))).toBeLessThanOrEqual(0.011);
    expect(s.keepMoreUsd).toBe(Math.min(s.keepMoreVsWireUsd, s.keepMoreVsCardUsd));
    expectSane(s);
  });

  it("caps fees at the invoice value, so a tiny wire never goes negative", () => {
    const s = calculateRailSavings({ currency: "EUR", amount: "10", eurUsdE7: EURC, xlmUsdE7: XLM });
    expect(s.rails.wire.totalCostUsd).toBe(10.7);
    expect(s.rails.wire.netUsd).toBe(0);
    expect(s.rails.wire.costPct).toBe(100);
    expect(s.keepMoreVsWireUsd).toBe(10.7);
    expectSane(s);
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY, "", "abc", "-1", "1e9", "0.00"])("returns all-zero, never NaN or negative, for amount %s", (amount) => {
    const s = calculateRailSavings({ currency: "EUR", amount, eurUsdE7: EURC, xlmUsdE7: XLM });
    expect(s.valid).toBe(false);
    expect(s.invoiceUsd).toBe(0);
    expect(s.keepMoreUsd).toBe(0);
    expect(s.xlmPreviewStroops).toBeNull();
    expectSane(s);
  });

  it("treats a missing or zero EUR rate as invalid and a missing XLM rate as no preview", () => {
    expect(calculateRailSavings({ currency: "EUR", amount: "500", eurUsdE7: "0" }).valid).toBe(false);
    expect(calculateRailSavings({ currency: "EUR", amount: "500", eurUsdE7: "bad" }).valid).toBe(false);
    const usd = calculateRailSavings({ currency: "USD", amount: "500", eurUsdE7: "0" });
    expect(usd.valid).toBe(true);
    expect(usd.xlmPreviewStroops).toBeNull();
    expectSane(usd);
  });

  it("labels the wire and card figures as typical published benchmarks", () => {
    expect(RAIL_BENCHMARKS.wire.note).toMatch(/typical published retail wire benchmarks/);
    expect(RAIL_BENCHMARKS.card.note).toMatch(/typical published/);
    expect(RAIL_BENCHMARKS.paidmark).toMatchObject({ fixedFeeUsd: "0", feeBps: 0, fxMarkupBps: 0, payerGasUsd: "0" });
  });
});
