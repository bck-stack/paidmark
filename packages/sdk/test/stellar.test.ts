import { createHash } from "node:crypto";
import { Address, Keypair, buildAuthorizationEntryPreimage, inspectAuthEntry, scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  TESTNET,
  authorizeWithDelegates,
  buildWebAuthnSigScVal,
  contractErrorCode,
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

describe("CAP-71 delegated guardian signing", () => {
  const ACCOUNT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
  const rotateEntry = (): xdr.SorobanAuthorizationEntry => {
    const sc = new Address(ACCOUNT).toScAddress();
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({ address: sc, nonce: 7n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
      ),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: sc,
            functionName: "rotate_passkey",
            args: [scv.bytes(new Uint8Array(16).fill(1)), scv.bytes(Uint8Array.of(4, ...new Uint8Array(64).fill(2)))],
          }),
        ),
        subInvocations: [],
      }),
    });
  };

  it("wraps the account entry in ADDRESS_WITH_DELEGATES and signs only the guardian node", async () => {
    const guardian = Keypair.random();
    const signed = await authorizeWithDelegates(rotateEntry(), [guardian], 5_000, TESTNET.networkPassphrase);
    const info = inspectAuthEntry(signed);
    expect(info.credentialType).toBe("addressWithDelegates");
    expect(info.address).toBe(ACCOUNT);
    expect(info.nonce).toBe(7n);
    expect(info.signatureExpirationLedger).toBe(5_000);
    expect(info.signers).toHaveLength(2);
    // The passkey account itself does not sign: its __check_auth delegates.
    expect(info.signers[0]).toMatchObject({ address: ACCOUNT, signed: false });
    const g = info.signers[1]!;
    expect(g.address).toBe(guardian.publicKey());
    expect(g.signed).toBe(true);
    expect(g.signatures?.[0]?.publicKey).toBe(guardian.publicKey());
    // The guardian signed the shared address-bound payload.
    const preimage = buildAuthorizationEntryPreimage(signed, 5_000, TESTNET.networkPassphrase);
    const payload = createHash("sha256").update(preimage.toXdr()).digest();
    expect(guardian.verify(payload, Buffer.from(g.signatures![0]!.signature))).toBe(true);
    expect(Keypair.random().verify(payload, Buffer.from(g.signatures![0]!.signature))).toBe(false);
  });

  it("requires at least one delegate", async () => {
    await expect(authorizeWithDelegates(rotateEntry(), [], 5_000, TESTNET.networkPassphrase)).rejects.toThrow(/delegate/);
  });
});

describe("contractErrorCode", () => {
  const event = (topics: xdr.ScVal[], data: xdr.ScVal) =>
    new xdr.DiagnosticEvent({
      inSuccessfulContractCall: false,
      event: new xdr.ContractEvent({
        ext: xdr.ExtensionPoint.v0(),
        contractId: null,
        type: xdr.ContractEventType.diagnostic,
        body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })),
      }),
    });

  it("finds the contract error of a transaction that failed on the ledger", () => {
    const error = xdr.ScVal.scvError(xdr.ScError.sceContract(22));
    expect(contractErrorCode([event([scv.symbol("fn_call")], xdr.ScVal.scvVoid()), event([scv.symbol("error"), error], xdr.ScVal.scvVoid())])).toBe(22);
    expect(contractErrorCode([event([scv.symbol("fn_return")], xdr.ScVal.scvVoid())])).toBeNull();
    expect(contractErrorCode([])).toBeNull();
  });
});
