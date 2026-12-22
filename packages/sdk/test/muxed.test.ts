import { encodeMuxedContractAddress } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  TESTNET,
  decodeMuxedContractLocal,
  deriveInvoiceAddress,
  encodeMuxedContractLocal,
  isMuxedContractAddress,
  parseInvoiceAddress,
  verifyInvoiceAddress,
} from "../src/index.js";

const ESCROW = TESTNET.nativeSac;

describe("CAP-84 invoice addresses", () => {
  it("derives the known W address for id 1001", () => {
    expect(deriveInvoiceAddress(ESCROW, 1001)).toBe("WDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCAAAAAAAAAAD5F2AM");
  });

  it("local codec matches the Stellar SDK for edge ids", () => {
    for (const id of ["0", "1", "1001", "1002", "4294967296", "18446744073709551615"]) {
      expect(encodeMuxedContractLocal(ESCROW, id)).toBe(encodeMuxedContractAddress(ESCROW, id));
    }
  });

  it("parses back to contract and decimal id", () => {
    const w = deriveInvoiceAddress(ESCROW, "1003");
    expect(w.startsWith("W")).toBe(true);
    expect(w.length).toBe(69);
    expect(parseInvoiceAddress(w)).toEqual({ contractId: ESCROW, invoiceId: "1003" });
    expect(decodeMuxedContractLocal(w)).toEqual({ contractId: ESCROW, invoiceId: "1003" });
  });

  it("verifies ownership of an address", () => {
    const w = deriveInvoiceAddress(ESCROW, 1001);
    expect(verifyInvoiceAddress(w, ESCROW, 1001)).toBe(true);
    expect(verifyInvoiceAddress(w, ESCROW, 1002)).toBe(false);
    expect(verifyInvoiceAddress(w, TESTNET.usdcSac, 1001)).toBe(false);
  });

  it("rejects bad checksums, G/C addresses and invalid ids", () => {
    const w = deriveInvoiceAddress(ESCROW, 1001);
    const broken = w.slice(0, -1) + (w.endsWith("A") ? "B" : "A");
    expect(isMuxedContractAddress(broken)).toBe(false);
    expect(isMuxedContractAddress(ESCROW)).toBe(false);
    expect(() => parseInvoiceAddress(ESCROW)).toThrow();
    expect(() => deriveInvoiceAddress(ESCROW, "10.5")).toThrow();
    expect(() => encodeMuxedContractLocal(ESCROW, "18446744073709551616")).toThrow();
    expect(() => encodeMuxedContractLocal("GBS4CXNTZZC2IUN64LUMTPNZMUDAQBCA3ETK5NATSYVMV4YZYTUIXA2M", 1)).toThrow();
  });

  it("gives every invoice a distinct address", () => {
    const set = new Set(Array.from({ length: 50 }, (_, i) => deriveInvoiceAddress(ESCROW, 1001 + i)));
    expect(set.size).toBe(50);
  });
});
