import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  TESTNET,
  buildWebAuthnSigScVal,
  createSoftwarePasskey,
  explorerTx,
  scv,
  signWithSoftwarePasskey,
  toJsonSafe,
} from "../src/index.js";

describe("ScVal builders", () => {
  it("encodes WebAuthnSigData as a sorted symbol-keyed map", async () => {
    const pk = await createSoftwarePasskey();
    const sig = await signWithSoftwarePasskey(pk, new Uint8Array(32));
    const v = buildWebAuthnSigScVal(sig);
    const native = scValToNative(v) as Record<string, Uint8Array>;
    expect(Object.keys(native)).toEqual(["authenticator_data", "client_data_json", "signature"]);
    expect(new Uint8Array(native.signature!)).toEqual(sig.signature);
    const roundTrip = xdr.ScVal.fromXDR(v.toXDR("base64"), "base64");
    expect(roundTrip.toXDR("base64")).toBe(v.toXDR("base64"));
  });

  it("rejects non 64-byte signatures", () => {
    expect(() =>
      buildWebAuthnSigScVal({ signature: new Uint8Array(70), authenticatorData: new Uint8Array(37), clientDataJson: new Uint8Array(1) }),
    ).toThrow();
  });

  it("encodes integers with the right Soroban types", () => {
    expect(scValToNative(scv.u64(1001))).toBe(1001n);
    expect(scValToNative(scv.i128("891833334"))).toBe(891_833_334n);
    expect(scValToNative(scv.u32(150))).toBe(150);
    expect(scValToNative(scv.symbol("EURC"))).toBe("EURC");
    expect(scValToNative(scv.option(null))).toBeNull();
  });

  it("encodes W addresses as ScAddress values", () => {
    const w = "WDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCAAAAAAAAAAD5F2AM";
    expect(() => scv.address(w).toXDR("base64")).not.toThrow();
  });

  it("encodes SEP-40 Asset::Other enums", () => {
    expect(scValToNative(scv.enumVariant("Other", scv.symbol("XLM")))).toEqual(["Other", "XLM"]);
  });
});

describe("JSON normalization", () => {
  it("converts bigint, bytes and unit enums", () => {
    expect(
      toJsonSafe({ a: 5n, b: Uint8Array.of(1, 255), status: ["Funded"], list: [1n, 2n], none: undefined }),
    ).toEqual({ a: "5", b: "01ff", status: "Funded", list: ["1", "2"], none: null });
  });

  it("builds explorer links", () => {
    expect(explorerTx("ab")).toBe("https://stellar.expert/explorer/testnet/tx/ab");
    expect(TESTNET.networkPassphrase).toBe("Test SDF Network ; September 2015");
  });
});
