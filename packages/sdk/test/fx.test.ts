import { describe, expect, it } from "vitest";
import {
  PAIDMARK_ERRORS,
  PaidmarkContractError,
  computePayAmount,
  currencyToSymbol,
  describeContractError,
  formatUsdE7,
  fromE7,
  isPegHealthy,
  milestonePayouts,
  normalizePriceE7,
  parseContractErrorCode,
  receiptToCsv,
  receiptToJson,
  slippageBps,
  splitAmount,
  symbolToCurrency,
  toE7,
  validateBps,
  withinSlippage,
  type InvoiceReceipt,
} from "../src/index.js";

describe("fixed point parsing and formatting", () => {
  it("parses decimals into 7-decimal units", () => {
    expect(toE7("250")).toBe(2_500_000_000n);
    expect(toE7("0.0000001")).toBe(1n);
    expect(toE7("1.23456789")).toBe(12_345_678n);
    expect(toE7(25)).toBe(250_000_000n);
    expect(() => toE7("abc")).toThrow();
  });

  it("formats with grouping and truncation", () => {
    expect(fromE7(12_345_678_900_000n, 2)).toBe("1,234,567.89");
    expect(fromE7("10701819", 4)).toBe("1.0701");
    expect(formatUsdE7(10_000_000n, 2)).toBe("$1.00");
    expect(fromE7(-5n, 7)).toBe("-0.0000005");
  });
});

describe("FX math mirrors the contract", () => {
  it("normalizes Reflector 14-decimal prices", () => {
    expect(normalizePriceE7(107_018_192_146_599n, 14)).toBe(10_701_819n);
    expect(normalizePriceE7(12_345n, 3)).toBe(123_450_000n);
  });

  it("rounds the settlement amount up by one stroop", () => {
    expect(computePayAmount(250_000_000n, 10_702_000n, 3_000_000n)).toBe(891_833_334n);
    expect(computePayAmount(2_500_000_000n, 10_702_000n, 3_000_000n)).toBe(8_918_333_334n);
    expect(computePayAmount(1_000_000_000n, 10_000_000n, 10_000_000n)).toBe(1_000_000_000n);
    expect(() => computePayAmount(0n, 1n, 1n)).toThrow();
  });

  it("applies a symmetric inclusive slippage guard", () => {
    expect(withinSlippage(10_000n, 10_150n, 150)).toBe(true);
    expect(withinSlippage(10_000n, 9_849n, 150)).toBe(false);
    expect(slippageBps(10_000n, 10_150n)).toBe(150);
  });

  it("applies the depeg band", () => {
    expect(isPegHealthy(9_997_368n)).toBe(true);
    expect(isPegHealthy(9_799_999n)).toBe(false);
    expect(isPegHealthy(10_200_000n)).toBe(true);
  });

  it("splits with zero dust exactly like release_milestone", () => {
    const parts = splitAmount(445_916_667n, [8_000, 1_500, 500]);
    expect(parts).toEqual([356_733_333n, 66_887_500n, 22_295_834n]);
    expect(parts.reduce((a, b) => a + b, 0n)).toBe(445_916_667n);
    const ms = milestonePayouts(891_833_341n, [3_333, 3_333, 3_334]);
    expect(ms.reduce((a, b) => a + b, 0n)).toBe(891_833_341n);
  });

  it("validates bps lists", () => {
    expect(validateBps([8_000, 1_500, 500])).toBeNull();
    expect(validateBps([5_000, 4_000])).toMatch(/10,000/);
    expect(validateBps([])).not.toBeNull();
    expect(validateBps([10_000, 0])).not.toBeNull();
    expect(validateBps([2_000, 2_000, 2_000, 2_000, 1_000, 1_000])).not.toBeNull();
  });

  it("maps currencies to oracle tickers (EUR is the real fiat EUR/USD rate)", () => {
    expect(currencyToSymbol("EUR")).toBe("EUR");
    expect(currencyToSymbol("USD")).toBe("USDC");
    expect(symbolToCurrency("EUR")).toBe("EUR");
    expect(symbolToCurrency("EURC")).toBe("EUR");
    expect(symbolToCurrency("XLM")).toBeNull();
  });
});

describe("receipts", () => {
  const receipt: InvoiceReceipt = {
    invoiceId: "1001",
    reference: 'Q4 "Design", Retainer',
    escrowContractId: "C",
    muxedAddress: "W",
    network: "testnet",
    invoiceCurrency: "EURC",
    invoiceAmountE7: "250000000",
    paySymbol: "XLM",
    fundedAmount: "891833334",
    lockedFxRateE7: "35673333",
    lockedPayUsdE7: "267550000",
    fundedLedger: 10,
    status: "Completed",
    milestones: [
      {
        milestoneIndex: 0,
        label: "Delivery",
        payoutAmount: "445916667",
        payoutUsdE7: "133775000",
        releasedAt: 1,
        releasedLedger: 11,
        txHash: "abc",
        payouts: [
          { recipient: "CA", bps: 8000, amount: "356733333" },
          { recipient: "GB", bps: 2000, amount: "89183334" },
        ],
      },
    ],
  };

  it("exports CSV with one row per payout and escaped cells", () => {
    const csv = receiptToCsv(receipt).trim().split("\n");
    expect(csv).toHaveLength(3);
    expect(csv[0]).toContain("invoice_id,reference");
    expect(csv[1]).toContain('"Q4 ""Design"", Retainer"');
    expect(csv[1]).toContain("35.6733333");
  });

  it("exports JSON", () => {
    expect(JSON.parse(receiptToJson(receipt)).milestones[0].payouts).toHaveLength(2);
  });
});

describe("contract errors", () => {
  it("parses Soroban error strings", () => {
    const raw = "HostError: Error(Contract, #15)\n...";
    expect(parseContractErrorCode(raw)).toBe(15);
    expect(describeContractError(raw)).toMatch(/SlippageExceeded/);
    expect(new PaidmarkContractError(raw).errorName).toBe("SlippageExceeded");
    expect(parseContractErrorCode("no code")).toBeNull();
  });

  it("covers the 48 codes of the escrow and the accounts and the 10 of the income proofs", () => {
    expect(Object.keys(PAIDMARK_ERRORS)).toHaveLength(58);
    expect(PAIDMARK_ERRORS[70]).toBeDefined();
    expect(PAIDMARK_ERRORS[42]?.name).toBe("SealedOfferMismatch");
    expect(PAIDMARK_ERRORS[40]?.name).toBe("InvalidDateTerms");
    expect(PAIDMARK_ERRORS[41]?.name).toBe("FileKeyNeeded");
    expect(PAIDMARK_ERRORS[37]?.name).toBe("SecondPriceMissing");
    expect(PAIDMARK_ERRORS[35]?.name).toBe("MissingDeliveryHash");
    expect(PAIDMARK_ERRORS[33]?.name).toBe("OracleDivergence");
    expect(PAIDMARK_ERRORS[34]?.name).toBe("InsufficientUnallocated");
    expect(PAIDMARK_ERRORS[27]?.name).toBe("FuturePriceTimestamp");
    expect(PAIDMARK_ERRORS[28]?.name).toBe("TxAlreadyReconciled");
    expect(PAIDMARK_ERRORS[29]?.name).toBe("MilestonePendingReview");
    expect(PAIDMARK_ERRORS[30]?.name).toBe("MilestoneDisputed");
    expect(PAIDMARK_ERRORS[31]?.name).toBe("MilestoneNotDelivered");
    expect(PAIDMARK_ERRORS[32]?.name).toBe("ReviewWindowClosed");
  });
});
