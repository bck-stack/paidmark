import { describe, expect, it } from "vitest";
import {
  BOOKKEEPING_COLUMNS,
  PAIDMARK_ERRORS,
  authDataRpIdHash,
  batchCsv,
  bookkeepingCsv,
  bookkeepingRows,
  buildAuthenticatorData,
  bytesToHex,
  createSoftwarePasskey,
  describeContractError,
  invoicePayLink,
  invoiceReceiptLink,
  isoSeconds,
  parseInvoiceParam,
  plainE7,
  rpIdHash,
  signWithSoftwarePasskey,
  type BookkeepingEntry,
} from "../src/index.js";

describe("RP ID hash pinning helpers", () => {
  it("rpIdHash is SHA-256 of the RP ID (WebAuthn localhost vector)", async () => {
    expect(bytesToHex(await rpIdHash("localhost"))).toBe("49960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d9763");
    await expect(rpIdHash("")).rejects.toThrow();
  });

  it("software assertions start with the passkey's RP ID hash", async () => {
    const pk = await createSoftwarePasskey("paidmark.local");
    const sig = await signWithSoftwarePasskey(pk, new Uint8Array(32));
    expect(authDataRpIdHash(sig.authenticatorData)).toEqual(await rpIdHash("paidmark.local"));
    expect(authDataRpIdHash(await buildAuthenticatorData("localhost"))).toEqual(await rpIdHash("localhost"));
    expect(() => authDataRpIdHash(new Uint8Array(36))).toThrow();
  });

  it("maps contract error #26 to RpIdMismatch", () => {
    expect(PAIDMARK_ERRORS[26]?.name).toBe("RpIdMismatch");
    expect(describeContractError("HostError: Error(Contract, #26)")).toMatch(/^RpIdMismatch \(#26\)/);
  });
});

const funded: BookkeepingEntry = {
  invoice: {
    id: "1001",
    reference: "Q4 Design Retainer, phase 1",
    status: "Completed",
    invoice_currency: "EURC",
    invoice_amount_e7: "250000000",
    pay_symbol: "XLM",
    locked_fx_rate_e7: "96704000",
    funded_amount: "2417600000",
    funded_at: "1797943800",
    muxedAddress: "WDUJ",
  },
  receipts: [
    { milestone_index: 1, label: "Sign-off", payout_amount: "1208800000", released_at: "1797943900" },
    { milestone_index: 0, label: "Delivery", payout_amount: "1208800000", released_at: "1797943850" },
  ],
  fundingTxHash: "aa".repeat(32),
  releaseTxHashes: { 0: "bb".repeat(32) },
};

describe("bookkeeping CSV", () => {
  it("writes the accounting header and one row per funding and release", () => {
    const csv = bookkeepingCsv([funded]);
    const lines = csv.trim().split("\n");
    expect(lines[0]).toBe(BOOKKEEPING_COLUMNS.join(","));
    expect(lines[0]).toBe(
      "Date,InvoiceId,Reference,Status,Currency,InvoiceAmount,SettlementAsset,LockedFxRate,FundedStroops,ReleasedStroops,DiscountStroops,LateFee,MuxedAddress,TxHash",
    );
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe(
      `2026-12-22T12:50:00Z,1001,"Q4 Design Retainer, phase 1",Funded,EUR,25.00,XLM,9.6704000,2417600000,0,0,0.00,WDUJ,${"aa".repeat(32)}`,
    );
    expect(lines[2]).toContain("[m0 Delivery]");
    expect(lines[2]).toContain("bb".repeat(32));
    expect(lines[3]).toContain("[m1 Sign-off]");
  });

  it("skips unfunded invoices and keeps funded and released totals exact", () => {
    const draft: BookkeepingEntry = { invoice: { ...funded.invoice, id: "1009", status: "Draft", funded_amount: "0" }, receipts: [] };
    const rows = bookkeepingRows([draft, funded]);
    expect(rows.every((r) => r[1] === "1001")).toBe(true);
    const fundedSum = rows.reduce((a, r) => a + BigInt(r[8]!), 0n);
    const releasedSum = rows.reduce((a, r) => a + BigInt(r[9]!), 0n);
    expect(fundedSum).toBe(2_417_600_000n);
    expect(releasedSum).toBe(2_417_600_000n);
  });

  it("formats plain decimals and ISO dates for spreadsheet import", () => {
    expect(plainE7("12345678901234", 2)).toBe("1234567.89");
    expect(isoSeconds("0")).toBe("");
    expect(isoSeconds(1797943800)).toBe("2026-12-22T12:50:00Z");
  });
});

describe("pay links and batch CSV", () => {
  it("builds and parses shareable checkout links", () => {
    expect(invoicePayLink("http://127.0.0.1:8788/", 1003)).toBe("http://127.0.0.1:8788/?invoice=1003");
    expect(() => invoicePayLink("http://x", "10a")).toThrow();
    expect(parseInvoiceParam("?invoice=1003")).toBe(1003);
    expect(parseInvoiceParam("?invoice=abc")).toBeNull();
    expect(parseInvoiceParam("?tab=escrow")).toBeNull();
    expect(parseInvoiceParam("?invoice=0")).toBeNull();
    expect(parseInvoiceParam("?receipt=1001", "receipt")).toBe(1001);
    expect(parseInvoiceParam("?receipt=1001")).toBeNull();
    expect(parseInvoiceParam("?receipt=1x", "receipt")).toBeNull();
    expect(invoiceReceiptLink("http://127.0.0.1:8788/", 1001)).toBe("http://127.0.0.1:8788/?receipt=1001");
    expect(() => invoiceReceiptLink("http://x", "-1")).toThrow();
  });

  it("writes one batch row per created payroll invoice", () => {
    const csv = batchCsv([
      {
        invoiceId: 1010,
        contractor: "Elena K. - Berlin",
        reference: "Payroll: Elena K.",
        currency: "EUR",
        amount: "10",
        paySymbol: "XLM",
        quotedStroops: "967040000",
        contractorBps: 8000,
        taxReserveBps: 2000,
        muxedAddress: "WDUJ",
        payLink: "http://127.0.0.1:8788/?invoice=1010",
        txHash: "cc".repeat(32),
      },
    ]);
    const [header, row] = csv.trim().split("\n");
    expect(header).toBe(
      "InvoiceId,Contractor,Reference,Currency,InvoiceAmount,SettlementAsset,QuotedStroops,ContractorBps,TaxReserveBps,MuxedAddress,PayLink,TxHash",
    );
    expect(row).toBe(`1010,Elena K. - Berlin,Payroll: Elena K.,EUR,10,XLM,967040000,8000,2000,WDUJ,http://127.0.0.1:8788/?invoice=1010,${"cc".repeat(32)}`);
  });
});
