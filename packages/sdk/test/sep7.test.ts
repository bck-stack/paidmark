import { Asset, Networks, StrKey, encodeMuxedContractAddress } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  TESTNET,
  TESTNET_USDC_ISSUER,
  buildSep0007PayUri,
  deriveInvoiceAddress,
  isAccountIdLocal,
  isContractIdLocal,
  isMuxedAccountLocal,
  isValidPayDestination,
  normalizeSep7Amount,
  parseSep0007PayUri,
  stroopsToSep7Amount,
} from "../src/index.js";

const ESCROW = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";
const W1003 = deriveInvoiceAddress(ESCROW, 1003);
const PASS = TESTNET.networkPassphrase;

describe("SEP-0007 pay URIs", () => {
  it("builds a native XLM URI to a W... address with no memo", () => {
    const uri = buildSep0007PayUri({ destination: W1003, amount: "240.3854309", networkPassphrase: PASS });
    expect(uri).toBe(
      `web+stellar:pay?destination=${W1003}&amount=240.3854309&network_passphrase=Test%20SDF%20Network%20%3B%20September%202015`,
    );
    expect(uri).not.toMatch(/memo/);
    expect(uri).not.toMatch(/asset_code/);
    // `assetCode: "XLM"` without an issuer is also native.
    expect(buildSep0007PayUri({ destination: W1003, amount: "1", assetCode: "XLM" })).toBe(`web+stellar:pay?destination=${W1003}&amount=1`);
  });

  it("builds a Testnet USDC URI whose issuer maps to the registered USDC SAC", () => {
    expect(new Asset("USDC", TESTNET_USDC_ISSUER).contractId(Networks.TESTNET)).toBe(TESTNET.usdcSac);
    const uri = buildSep0007PayUri({
      destination: W1003,
      amount: "25.50",
      assetCode: "USDC",
      assetIssuer: TESTNET_USDC_ISSUER,
      networkPassphrase: PASS,
      msg: "Invoice #1003: Website Rebuild & QA",
    });
    const p = parseSep0007PayUri(uri);
    expect(p).toEqual({
      destination: W1003,
      amount: "25.5",
      asset_code: "USDC",
      asset_issuer: TESTNET_USDC_ISSUER,
      network_passphrase: PASS,
      msg: "Invoice #1003: Website Rebuild & QA",
    });
    expect(uri).toContain("msg=Invoice%20%231003%3A%20Website%20Rebuild%20%26%20QA");
    expect(uri).not.toMatch(/memo/);
  });

  it("rejects invalid destinations", () => {
    const broken = W1003.slice(0, -1) + (W1003.endsWith("A") ? "B" : "A");
    for (const destination of ["", "not-an-address", broken, ESCROW.toLowerCase(), "S" + ESCROW.slice(1), W1003 + "A"]) {
      expect(() => buildSep0007PayUri({ destination, amount: "1" })).toThrow(/destination/);
    }
  });

  it("rejects bad amounts, assets and long messages", () => {
    expect(() => buildSep0007PayUri({ destination: W1003, amount: "0" })).toThrow(/greater than 0/);
    expect(() => buildSep0007PayUri({ destination: W1003, amount: "-1" })).toThrow();
    expect(() => buildSep0007PayUri({ destination: W1003, amount: "1.12345678" })).toThrow();
    expect(() => buildSep0007PayUri({ destination: W1003, amount: "1", assetCode: "USDC" })).toThrow(/asset_issuer/);
    expect(() => buildSep0007PayUri({ destination: W1003, amount: "1", assetCode: "USDC", assetIssuer: ESCROW })).toThrow(/asset_issuer/);
    expect(() => buildSep0007PayUri({ destination: W1003, amount: "1", assetCode: "TOO-LONG-CODE!" , assetIssuer: TESTNET_USDC_ISSUER })).toThrow(/asset_code/);
    expect(() => buildSep0007PayUri({ destination: W1003, amount: "1", assetCode: "XLM", assetIssuer: TESTNET_USDC_ISSUER })).toThrow(/native/);
    expect(() => buildSep0007PayUri({ destination: W1003, amount: "1", assetIssuer: TESTNET_USDC_ISSUER })).toThrow(/asset_code/);
    expect(() => buildSep0007PayUri({ destination: W1003, amount: "1", msg: "x".repeat(301) })).toThrow(/300/);
  });

  it("normalizes amounts and converts stroops", () => {
    expect(normalizeSep7Amount("0010.5000000")).toBe("10.5");
    expect(normalizeSep7Amount("0.0000001")).toBe("0.0000001");
    expect(normalizeSep7Amount("7")).toBe("7");
    expect(stroopsToSep7Amount("2403854309")).toBe("240.3854309");
    expect(stroopsToSep7Amount(10_000_000n)).toBe("1");
    expect(stroopsToSep7Amount("12345670000")).toBe("1234.567");
  });

  it("validates G, M, C and W destinations against the Stellar SDK", () => {
    const g = "GBS4CXNTZZC2IUN64LUMTPNZMUDAQBCA3ETK5NATSYVMV4YZYTUIXA2M";
    const m = StrKey.encodeMed25519PublicKey(Buffer.concat([StrKey.decodeEd25519PublicKey(g), Buffer.alloc(8, 1)]));
    expect(isAccountIdLocal(g)).toBe(StrKey.isValidEd25519PublicKey(g));
    expect(isMuxedAccountLocal(m)).toBe(true);
    expect(isContractIdLocal(ESCROW)).toBe(StrKey.isValidContract(ESCROW));
    expect(isAccountIdLocal(ESCROW)).toBe(false);
    for (const d of [g, m, ESCROW, W1003]) expect(isValidPayDestination(d)).toBe(true);
    expect(W1003).toBe(encodeMuxedContractAddress(ESCROW, "1003"));
  });
});
