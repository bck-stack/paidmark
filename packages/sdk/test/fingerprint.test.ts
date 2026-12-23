import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  RECEIPT_FINGERPRINT_VERSION,
  canonicalJson,
  canonicalReceipt,
  fingerprintOf,
  heartbeatFingerprint,
  receiptFingerprint,
  sha256Hex,
  verifyHeartbeatRun,
  verifyReceiptFingerprint,
  type HeartbeatRun,
  type ReceiptSourceInvoice,
  type ReceiptSourceMilestone,
} from "../src/index.js";

const ESCROW = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";
const W1001 = "WAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMEAAAAAAAAAAD5EMRY";
const CONTRACTOR = "CAHJB2Z5GEN67XEWOGHFYEZNPOXIMIVVGEHA6O5YEAEAROOQWGQQK6BY";
const TAX = "GBMWC3OL7GJTZLNLG7L7MSIZFPXGC4KZ2MBM3S5RZ24LIV4D4VXAQXKI";
const STUDIO = "GC4WFGZ2WLZVMCWKYE5QUI72DPGWQAIKHJI7YR4SSGBCIN5PCFM5NKCM";

const invoice: ReceiptSourceInvoice = {
  id: "1001",
  reference: "Q4 Design Retainer",
  status: "Completed",
  payer: "CCHYGBBFW7G4HIWQSJU2KXCTCWRSWC47MSCK44EEQX3QSZCZHPBG3FHG",
  invoice_currency: "EURC",
  invoice_amount_e7: "250000000",
  pay_token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  pay_symbol: "XLM",
  locked_fx_rate_e7: "96154172",
  locked_pay_usd_e7: "267550000",
  funded_amount: "2403854309",
  released_amount: "2403854309",
  refunded_amount: "0",
  funded_at: "1798000000",
  funded_ledger: 6385208,
  funding_method: "MuxedDeposit",
  milestones: [
    { label: "Delivery", bps: 5000 },
    { label: "Sign-off", bps: 5000 },
  ],
  released: [true, true],
  splits: [
    { recipient: CONTRACTOR, bps: 8000 },
    { recipient: TAX, bps: 1500 },
    { recipient: STUDIO, bps: 500 },
  ],
  muxedAddress: W1001,
};

const receipts: ReceiptSourceMilestone[] = [
  {
    milestone_index: 1,
    label: "Sign-off",
    payout_amount: "1201927155",
    payout_usd_e7: "133775000",
    locked_fx_rate_e7: "96154172",
    payouts: [
      { recipient: CONTRACTOR, bps: 8000, amount: "961541724" },
      { recipient: TAX, bps: 1500, amount: "180289073" },
      { recipient: STUDIO, bps: 500, amount: "60096358" },
    ],
    released_at: "1798000020",
    released_ledger: 6385210,
  },
  {
    milestone_index: 0,
    label: "Delivery",
    payout_amount: "1201927154",
    payout_usd_e7: "133775000",
    locked_fx_rate_e7: "96154172",
    payouts: [
      { recipient: CONTRACTOR, bps: 8000, amount: "961541723" },
      { recipient: TAX, bps: 1500, amount: "180289073" },
      { recipient: STUDIO, bps: 500, amount: "60096358" },
    ],
    released_at: "1798000010",
    released_ledger: 6385209,
  },
];

describe("canonicalJson", () => {
  it("sorts keys recursively, drops undefined and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 1], c: "x" }, u: undefined })).toBe('{"a":{"c":"x","d":[3,1]},"b":1}');
    expect(canonicalJson({ big: 10n, n: null, t: true })).toBe('{"big":"10","n":null,"t":true}');
    expect(() => canonicalJson({ x: Number.NaN })).toThrow(/non-finite/);
  });

  it("hashes with SHA-256 identical to node:crypto", async () => {
    const text = canonicalJson({ hello: "paidmark", n: 1 });
    expect(await sha256Hex(text)).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
    expect(await fingerprintOf({ n: 1, hello: "paidmark" })).toBe(await sha256Hex(text));
  });
});

describe("canonical receipt fingerprint", () => {
  it("covers invoice id, escrow, W... address, locked FX, funded stroops, receipts and splits", () => {
    const r = canonicalReceipt(invoice, receipts, ESCROW);
    expect(r.version).toBe(RECEIPT_FINGERPRINT_VERSION);
    expect(r).toMatchObject({ invoiceId: "1001", escrowContractId: ESCROW, muxedAddress: W1001, lockedFxRateE7: "96154172", fundedStroops: "2403854309" });
    expect(r.splits).toHaveLength(3);
    expect(r.milestones.map((m) => m.receipt?.payoutStroops)).toEqual(["1201927154", "1201927155"]);
  });

  it("is deterministic: same data, any receipt order and any key order give the same hash", async () => {
    const a = await receiptFingerprint(canonicalReceipt(invoice, receipts, ESCROW));
    const shuffled = Object.fromEntries(Object.entries(invoice).reverse()) as unknown as ReceiptSourceInvoice;
    const b = await receiptFingerprint(canonicalReceipt(shuffled, [...receipts].reverse(), ESCROW));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
    expect(await receiptFingerprint(JSON.parse(JSON.stringify(canonicalReceipt(invoice, receipts, ESCROW))))).toBe(a);
    expect(await verifyReceiptFingerprint(canonicalReceipt(invoice, receipts, ESCROW), a.toUpperCase())).toBe(true);
  });

  it.each([
    ["funded stroops", (i: ReceiptSourceInvoice) => ({ ...i, funded_amount: "2403854310" }), (r: ReceiptSourceMilestone[]) => r],
    ["locked FX rate", (i: ReceiptSourceInvoice) => ({ ...i, locked_fx_rate_e7: "96154173" }), (r: ReceiptSourceMilestone[]) => r],
    ["split line", (i: ReceiptSourceInvoice) => ({ ...i, splits: [{ recipient: CONTRACTOR, bps: 7999 }, ...i.splits.slice(1)] }), (r: ReceiptSourceMilestone[]) => r],
    ["payout amount", (i: ReceiptSourceInvoice) => i, (r: ReceiptSourceMilestone[]) => [{ ...r[0]!, payouts: [{ ...r[0]!.payouts[0]!, amount: "961541725" }, ...r[0]!.payouts.slice(1)] }, r[1]!]],
    ["missing receipt", (i: ReceiptSourceInvoice) => i, (r: ReceiptSourceMilestone[]) => r.slice(0, 1)],
    ["status", (i: ReceiptSourceInvoice) => ({ ...i, status: "Funded" }), (r: ReceiptSourceMilestone[]) => r],
  ])("changes when the %s is tampered with", async (_what, inv, rec) => {
    const good = await receiptFingerprint(canonicalReceipt(invoice, receipts, ESCROW));
    const bad = canonicalReceipt(inv(invoice), rec(receipts), ESCROW);
    expect(await receiptFingerprint(bad)).not.toBe(good);
    expect(await verifyReceiptFingerprint(bad, good)).toBe(false);
  });

  it("refuses a W... address that does not belong to the escrow and invoice id", () => {
    expect(() => canonicalReceipt({ ...invoice, id: "1002" }, receipts, ESCROW)).toThrow(/W\.\.\. address/);
    const noW = { ...invoice, muxedAddress: undefined };
    expect(canonicalReceipt(noW, receipts, ESCROW).muxedAddress).toBe(W1001);
  });
});

describe("heartbeat run fingerprint", () => {
  const body: Omit<HeartbeatRun, "fingerprint"> = {
    version: "paidmark-heartbeat-v2",
    run: 1,
    source: "script",
    network: "stellar-testnet",
    startedAt: "2026-12-22T20:00:00.000Z",
    ledger: 6390000,
    protocolVersion: 30,
    elapsedMs: 900,
    xlmSpent: "0",
    pass: true,
    passed: 1,
    total: 1,
    reflector: null,
    reflectorFingerprint: null,
    escrowStats: null,
    invoices: [],
    passkey: null,
    checks: [{ id: "x", name: "x", pass: true, value: "ok", ms: 1 }],
  };

  it("verifies an untouched run and rejects an edited one", async () => {
    const run: HeartbeatRun = { ...body, fingerprint: await heartbeatFingerprint(body) };
    expect(await verifyHeartbeatRun(run)).toBe(true);
    expect(await heartbeatFingerprint(run)).toBe(run.fingerprint);
    expect(await verifyHeartbeatRun({ ...run, ledger: run.ledger + 1 })).toBe(false);
    expect(await verifyHeartbeatRun({ ...run, checks: [{ ...run.checks[0]!, pass: false }] })).toBe(false);
  });
});
