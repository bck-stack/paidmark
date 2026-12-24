import { describe, expect, it } from "vitest";
import { NO_DATE_TERMS, afterDiscount, auditInvoice, coversInvoice, payStage, quotedDue, type InvoiceJson } from "../src/index.js";

const dates = { early_until: "1000", early_bps: 200, due_ts: "2000", late_bps: 500 };
const invoice = (over: Partial<InvoiceJson> = {}): InvoiceJson =>
  ({ id: "1", status: "Draft", dates, quoted_pay_amount_stroops: "10000", max_slippage_bps: 150, invoice_amount_e7: "20000", milestones: [{ label: "a", bps: 10_000 }], released: [false], splits: [], ...over }) as InvoiceJson;

describe("date terms", () => {
  it("splits time at the last second of each period, like the contract", () => {
    const inv = invoice();
    expect([1000, 1001, 2000, 2001].map((t) => payStage(inv, t))).toEqual(["early", "plain", "plain", "late"]);
    expect([1, 5_000_000_000].map((t) => payStage(invoice({ dates: NO_DATE_TERMS }), t))).toEqual(["plain", "plain"]);
    expect([1000, 1500, 2001].map((t) => [quotedDue(inv, t), afterDiscount(inv, 10_000n, t)])).toEqual([
      [10_000n, 9_800n],
      [10_000n, 10_000n],
      [10_500n, 10_000n],
    ]);
  });

  it("knows what pays the invoice: the full amount, or the amount without the discount", () => {
    const inv = invoice();
    expect(coversInvoice(inv, 10_000n, 9_800n, 1000)).toBe(true);
    expect(coversInvoice(inv, 10_000n, 9_799n, 1000)).toBe(false);
    expect(coversInvoice(inv, 10_000n, 9_999n, 1500)).toBe(false);
    expect(coversInvoice(inv, 10_500n, 10_000n, 2001)).toBe(false);
    expect(coversInvoice(inv, 10_500n, 10_500n, 2001)).toBe(true);
    // After a price tick the slippage floor of both quotes counts.
    expect(coversInvoice(inv, 10_010n, 9_860n, 1500)).toBe(true);
    expect(coversInvoice(inv, 10_010n, 0n, 1500)).toBe(false);
  });

  it("the audit recomputes the discount and the fee from the dates", () => {
    const paid = (at: string, funded: string, discount: string, fee: string) =>
      auditInvoice(invoice({ status: "Funded", pay_symbol: "XLM", funded_at: at, funded_amount: funded, released_amount: "0", refunded_amount: "0", discount_amount: discount, late_fee_e7: fee }), []).result.problems;
    expect(paid("900", "9800", "200", "0")).toEqual([]);
    expect(paid("900", "9800", "0", "0")).toEqual([]);
    expect(paid("2500", "10500", "0", "1000")).toEqual([]);
    expect(paid("1500", "9800", "200", "0")[0]).toContain("early payment discount");
    expect(paid("2500", "10000", "0", "0")[0]).toContain("late fee");
  });
});
