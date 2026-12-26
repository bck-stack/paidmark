import { describe, expect, it } from "vitest";
import {
  Keypair,
  PAIDMARK_BATCH_BUDGET,
  PAIDMARK_BATCH_MAX_ROWS,
  buildCreateBatchArgs,
  scValToNative,
  validateBatchRows,
  type BatchRowInput,
} from "../src/index.js";

const ESCROW = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";
const CREATOR = Keypair.random().publicKey();
const PAY_TOKEN = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const TAX = Keypair.random().publicKey();

function sampleRow(i = 1): BatchRowInput {
  return {
    reference: `Payroll row ${i}`,
    invoiceCurrency: "EUR",
    invoiceAmountE7: 100_000_000n,
    payToken: PAY_TOKEN,
    paySymbol: "USDC",
    maxSlippageBps: 150,
    expiryTs: 1_800_000_000,
    milestones: [{ label: "Delivery", bps: 10_000 }],
    splits: [
      { recipient: CREATOR, bps: 8_000 },
      { recipient: TAX, bps: 2_000 },
    ],
  };
}

describe("paidmark-batch SDK helpers", () => {
  it("exposes the measured 25-row single-transaction cap and budget table", () => {
    expect(PAIDMARK_BATCH_MAX_ROWS).toBe(25);
    const maxEntry = PAIDMARK_BATCH_BUDGET.find((b) => b.rows === PAIDMARK_BATCH_MAX_ROWS);
    expect(maxEntry).toBeDefined();
    expect(maxEntry!.writeEntries).toBeLessThanOrEqual(40);
    expect(maxEntry!.cpuPercent).toBeLessThan(100);
    expect(maxEntry!.authXdrPercent).toBeLessThan(100);
  });

  it("rejects empty batches, batches over 25 rows, and broken split sums", () => {
    expect(validateBatchRows([])).toEqual(["batch must contain at least 1 row"]);

    const tooMany = Array.from({ length: PAIDMARK_BATCH_MAX_ROWS + 1 }, (_, i) => sampleRow(i + 1));
    expect(validateBatchRows(tooMany)[0]).toContain("max per transaction is 25");

    const badSplit = sampleRow();
    badSplit.splits = [{ recipient: CREATOR, bps: 9_000 }];
    expect(validateBatchRows([badSplit])[0]).toContain("sum to 10000");
  });

  it("encodes valid batch arguments into Soroban ScVals with sorted struct keys", () => {
    const args = buildCreateBatchArgs(ESCROW, CREATOR, [sampleRow(1), sampleRow(2)]);
    expect(args).toHaveLength(3);
    expect(args[2]!.toXDR().length).toBeGreaterThan(0);
    const decoded = scValToNative(args[2]!) as Array<Record<string, unknown>>;
    expect(decoded).toHaveLength(2);
    expect(decoded[0]!.reference).toBe("Payroll row 1");
    expect(decoded[0]!.invoice_amount_e7).toBe(100_000_000n);
    const keys = Object.keys(decoded[0]!);
    expect(keys).toEqual([...keys].sort());
    expect(keys).toContain("invoice_amount_e7");
    expect(keys).toContain("splits");
    expect(keys).toContain("milestones");
  });
});
