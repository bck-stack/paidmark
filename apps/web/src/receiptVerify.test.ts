import { createHash } from "node:crypto";
import { canonicalJson, canonicalReceipt, type MilestoneReceiptJson } from "@paidmark/sdk/browser";
import { describe, expect, it } from "vitest";
import { sha256HexOf, verifyReceiptIntegrity } from "./receiptVerify";
import { CONTRACTOR, ESCROW, USDC_STUDIO_OPS, USDC_TAX_VAULT, makeInvoice } from "./test/fixtures";

const inv = makeInvoice({ status: "PartiallyReleased", released: [true, false], released_amount: "26710524" });
const receipts: MilestoneReceiptJson[] = [
  {
    invoice_id: inv.id,
    milestone_index: 0,
    label: "Brand kit",
    payout_amount: "26710524",
    payout_usd_e7: "26700000",
    locked_fx_rate_e7: inv.locked_fx_rate_e7,
    payouts: [
      { recipient: CONTRACTOR, bps: 8000, amount: "21368419" },
      { recipient: USDC_TAX_VAULT, bps: 1500, amount: "4006578" },
      { recipient: USDC_STUDIO_OPS, bps: 500, amount: "1335527" },
    ],
    released_at: "1797990200",
    released_ledger: 6400050,
  },
];
const json = canonicalJson(canonicalReceipt(inv, receipts, ESCROW));
const sha256 = createHash("sha256").update(json, "utf8").digest("hex");
const served = () => ({ receipt: canonicalReceipt(inv, receipts, ESCROW), canonicalJson: json, sha256 });

describe("canonical receipt SHA-256 verification in the browser", () => {
  it("crypto.subtle SHA-256 equals Node's SHA-256 of the same bytes", async () => {
    expect(await sha256HexOf(json)).toBe(sha256);
    expect(await sha256HexOf("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  it("passes all 5 checks for an untouched receipt rebuilt from on-chain reads", async () => {
    const v = await verifyReceiptIntegrity({ info: served(), detail: { invoice: inv, receipts }, invoiceId: 1008, expectedEscrow: ESCROW });
    expect(v.ok).toBe(true);
    expect(v.steps).toHaveLength(5);
    expect(v.steps.every((s) => s.ok)).toBe(true);
    expect(v.local).toBe(sha256);
  });

  it("fails when one payout stroop changed on-chain after the receipt was served", async () => {
    const changed = receipts.map((r) => ({ ...r, payouts: r.payouts.map((p, i) => (i === 2 ? { ...p, amount: "1335528" } : p)) }));
    const v = await verifyReceiptIntegrity({ info: served(), detail: { invoice: inv, receipts: changed }, invoiceId: 1008, expectedEscrow: ESCROW });
    expect(v.ok).toBe(false);
    expect(v.steps.find((s) => s.label.startsWith("Canonical JSON"))?.ok).toBe(false);
    expect(v.local).not.toBe(sha256);
  });

  it("fails when the served bytes or the published fingerprint were tampered with", async () => {
    const bytes = await verifyReceiptIntegrity({ info: { ...served(), canonicalJson: json.replace("26710524", "26710525") }, detail: { invoice: inv, receipts }, invoiceId: 1008 });
    expect(bytes.ok).toBe(false);
    const hash = await verifyReceiptIntegrity({ info: { ...served(), sha256: "0".repeat(64) }, detail: { invoice: inv, receipts }, invoiceId: 1008 });
    expect(hash.ok).toBe(false);
    expect(hash.steps.filter((s) => !s.ok)).toHaveLength(2);
  });

  it("fails for another escrow contract or another invoice's W... address", async () => {
    const escrow = await verifyReceiptIntegrity({ info: served(), detail: { invoice: inv, receipts }, invoiceId: 1008, expectedEscrow: "CDDRUCXMVFNF7MLNQOWSFT54JZNQUI4PVHWEMCBXP76DOHWT43SIEYVP" });
    expect(escrow.steps[0]!.ok).toBe(false);
    const wrongId = await verifyReceiptIntegrity({ info: served(), detail: { invoice: inv, receipts }, invoiceId: 1009 });
    expect(wrongId.steps[1]!.ok).toBe(false);
  });
});
