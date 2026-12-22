import { describe, expect, it } from "vitest";
import {
  TAX_SUMMARY_COLUMNS,
  classifyRecipient,
  splitAmount,
  taxSplitSummary,
  taxSummaryCsv,
  type TaxSummaryEntry,
} from "../src/index.js";

const CONTRACTOR = "CAHJB2Z5GEN67XEWOGHFYEZNPOXIMIVVGEHA6O5YEAEAROOQWGQQK6BY";
const TAX = "GBMWC3OL7GJTZLNLG7L7MSIZFPXGC4KZ2MBM3S5RZ24LIV4D4VXAQXKI";
const STUDIO = "GC4WFGZ2WLZVMCWKYE5QUI72DPGWQAIKHJI7YR4SSGBCIN5PCFM5NKCM";
const roles = { taxVaults: [TAX], studioOps: [STUDIO] };
const SPLITS = [
  { recipient: CONTRACTOR, bps: 8000 },
  { recipient: TAX, bps: 1500 },
  { recipient: STUDIO, bps: 500 },
];

/** Mirrors `release_milestone`: last unreleased milestone takes the exact remainder. */
function receipt(index: number, payout: bigint) {
  const shares = splitAmount(payout, SPLITS.map((s) => s.bps));
  return {
    milestone_index: index,
    payout_amount: payout.toString(),
    payouts: SPLITS.map((s, i) => ({ recipient: s.recipient, bps: s.bps, amount: shares[i]!.toString() })),
  };
}

function entry(id: number, status: string, funded: bigint, released: bigint, refunded: bigint, receipts: TaxSummaryEntry["receipts"], usd = 267_000_000n, asset = "XLM"): TaxSummaryEntry {
  return {
    invoice: {
      id: String(id),
      status,
      pay_symbol: asset,
      funded_amount: funded.toString(),
      released_amount: released.toString(),
      refunded_amount: refunded.toString(),
      locked_pay_usd_e7: usd.toString(),
    },
    receipts,
  };
}

// #1001: 2,403,854,309 stroops released out of order (m1 first, then m0 takes the remainder).
const F1 = 2_403_854_309n;
const m1 = (F1 * 5000n) / 10_000n;
const completed = entry(1001, "Completed", F1, F1, 0n, [receipt(1, m1), receipt(0, F1 - m1)]);
const partial = entry(1003, "Funded", 2_401_000_001n, 0n, 0n, []);
const half = entry(1004, "PartiallyReleased", 31_000_003n, 15_500_001n, 0n, [receipt(0, 15_500_001n)], 3_000_000n);
const refunded = entry(1005, "Refunded", 10_000_000n, 0n, 10_000_000n, [], 1_100_000n);
const draft = entry(1006, "Draft", 0n, 0n, 0n, []);
const usdc = entry(1007, "Completed", 50_000_000n, 50_000_000n, 0n, [receipt(0, 50_000_000n)], 50_000_000n, "USDC");

describe("tax reserve and split summary", () => {
  it("classifies recipients by role", () => {
    expect(classifyRecipient(TAX, roles)).toBe("tax");
    expect(classifyRecipient(STUDIO, roles)).toBe("studio");
    expect(classifyRecipient(CONTRACTOR, roles)).toBe("contractor");
  });

  it("aggregates routed, held and refunded stroops with 0 stranded", () => {
    const s = taxSplitSummary([draft, refunded, half, partial, completed], roles);
    expect(s.invoices).toBe(4);
    expect(s.rows.map((r) => r.invoiceId)).toEqual(["1001", "1003", "1004", "1005"]);
    const xlm = s.assets[0]!;
    expect(xlm.asset).toBe("XLM");
    expect(xlm.settledStroops).toBe(F1 + 2_401_000_001n + 31_000_003n + 10_000_000n);
    const routed = xlm.routed.contractor + xlm.routed.tax + xlm.routed.studio;
    expect(routed).toBe(F1 + 15_500_001n);
    expect(xlm.heldStroops).toBe(2_401_000_001n + 15_500_002n);
    expect(xlm.refundedStroops).toBe(10_000_000n);
    expect(xlm.settledStroops).toBe(routed + xlm.heldStroops + xlm.refundedStroops);
    expect(s.strandedStroops).toBe(0n);
    expect(s.invariantHolds).toBe(true);
  });

  it("routes 80/15/5 exactly on a completed invoice, even out of order", () => {
    const row = taxSplitSummary([completed], roles).rows[0]!;
    expect(row.routed.contractor + row.routed.tax + row.routed.studio).toBe(F1);
    expect(row.routed.tax).toBe((m1 * 1500n) / 10_000n + ((F1 - m1) * 1500n) / 10_000n);
    expect(row.routedUsdE7.contractor).toBeGreaterThan(row.routedUsdE7.tax);
    expect(row.routedUsdE7.contractor + row.routedUsdE7.tax + row.routedUsdE7.studio).toBeLessThanOrEqual(row.billedUsdE7);
    expect(row.strandedStroops).toBe(0n);
  });

  it("keeps assets separate and sums billed USD across them", () => {
    const s = taxSplitSummary([completed, usdc], roles);
    expect(s.assets.map((a) => a.asset)).toEqual(["USDC", "XLM"]);
    expect(s.billedUsdE7).toBe(267_000_000n + 50_000_000n);
    expect(s.assets[0]!.routed.contractor).toBe(40_000_000n);
  });

  it("flags stranded stroops when receipts do not add up", () => {
    const bad = structuredClone(completed);
    bad.receipts[0]!.payouts[2]!.amount = "0";
    const s = taxSplitSummary([bad], roles);
    expect(s.invariantHolds).toBe(false);
    expect(s.strandedStroops).toBeGreaterThan(0n);
  });

  it("exports a CSV with invoice rows and per-asset totals", () => {
    const csv = taxSummaryCsv(taxSplitSummary([completed, partial, usdc], roles));
    const lines = csv.trimEnd().split("\n");
    expect(lines[0]).toBe(TAX_SUMMARY_COLUMNS.join(","));
    expect(lines).toHaveLength(1 + 3 + 2);
    expect(lines[1]!.startsWith("Invoice,1001,Completed,XLM,26.7000000,2403854309,")).toBe(true);
    expect(lines.at(-2)!.startsWith("Total,,1 invoice,USDC,5.0000000,50000000,40000000,7500000,2500000,0,0,0,")).toBe(true);
    expect(lines.at(-1)!.startsWith(`Total,,2 invoices,XLM,`)).toBe(true);
    for (const l of lines.slice(1)) expect(l.split(",")).toHaveLength(TAX_SUMMARY_COLUMNS.length);
    expect(lines.filter((l) => l.startsWith("Total")).every((l) => l.split(",")[11] === "0")).toBe(true);
  });
});
