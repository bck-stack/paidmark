import { Keypair, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  PaidmarkContractError,
  TESTNET,
  bytesToHex,
  lookAtAccount,
  moveMoney,
  newRecoveryKey,
  parseRecoveryFile,
  recoveryFileText,
  rpIdHash,
  swapPasskey,
  type InvokeOptions,
  type PaidmarkStellar,
  type RecoveryFile,
} from "../src/index.js";

const ACCOUNT = TESTNET.reflectorOracle;
const key = newRecoveryKey();
const file: RecoveryFile = { kind: "paidmark-recovery", version: 1, networkPassphrase: TESTNET.networkPassphrase, account: ACCOUNT, rpId: "paidmark.local", recoveryKey: key.secret, createdAt: "2026-12-24T18:00:00.000Z" };

/** A ledger with one passkey account. `refuse` names tokens the receiver cannot take. */
async function ledger(o: { guardian?: string | null; balances?: Record<string, bigint>; refuse?: string[]; failSend?: string[]; rpId?: string } = {}) {
  const pin = bytesToHex(await rpIdHash(o.rpId ?? "paidmark.local"));
  const calls: InvokeOptions[] = [];
  const chain = {
    networkPassphrase: TESTNET.networkPassphrase,
    server: { getAccount: async () => ({}) },
    tokenBalance: async (token: string) => o.balances?.[token] ?? 0n,
    read: async (contract: string, method: string) => {
      if (method === "get_signer") return { value: { credential_id: "0102", guardian: o.guardian === undefined ? key.address : o.guardian, rp_id_hash: pin, rotation_count: 0 } };
      if (o.refuse?.includes(contract)) throw new PaidmarkContractError("HostError: Error(Contract, #13)");
      return { value: null };
    },
    invoke: async (c: InvokeOptions) => {
      calls.push(c);
      if (o.failSend?.includes(c.contractId)) throw new Error("the network is busy\nstack");
      return { hash: `${c.method}-${calls.length}`, explorerUrl: "https://stellar.expert/x" };
    },
  } as unknown as PaidmarkStellar;
  return { chain, calls };
}

const native = (args: xdr.ScVal[]) => args.map((a) => scValToNative(a) as unknown);
const to = Keypair.random().publicKey();

describe("recovery file", () => {
  it("survives a round trip with either way back in", () => {
    expect(parseRecoveryFile(recoveryFileText(file))).toEqual(file);
    const { recoveryKey: _, ...rest } = file;
    const withCode = { ...rest, recoveryCode: "ab".repeat(16) };
    expect(parseRecoveryFile(recoveryFileText(withCode))).toEqual(withCode);
    expect(recoveryFileText(file)).toContain("only way back into the account");
  });

  it.each<[string, unknown, RegExp]>([
    ["not JSON", "hello", /not a Paidmark recovery file/],
    ["another file", { kind: "invoice" }, /not a Paidmark recovery file/],
    ["null", null, /not a Paidmark recovery file/],
    ["a later version", { ...file, version: 2 }, /has version 2/],
    ["a mistyped account", { ...file, account: `${ACCOUNT.slice(0, -1)}A` }, /account address in this file is damaged/],
    ["a mistyped key", { ...file, recoveryKey: `${key.secret.slice(0, -1)}${key.secret.endsWith("A") ? "B" : "A"}` }, /recovery key in this file is damaged/],
    ["a short code", { ...file, recoveryKey: undefined, recoveryCode: "abc" }, /recovery code in this file is damaged/],
    ["both ways", { ...file, recoveryCode: "ab".repeat(16) }, /a recovery key or a recovery code/],
    ["neither way", { ...file, recoveryKey: undefined }, /a recovery key or a recovery code/],
  ])("refuses %s", (_name, body, message) => {
    expect(() => parseRecoveryFile(typeof body === "string" ? body : JSON.stringify(body))).toThrow(message);
  });
});

describe("rescue with the owner's key", () => {
  it("reads who guards the account and what it holds", async () => {
    const { chain } = await ledger({ balances: { [TESTNET.eurcSac]: 20_000_000n } });
    expect(await lookAtAccount(chain, ACCOUNT)).toMatchObject({ guardian: key.address, rotationCount: 0, holds: [{ symbol: "EURC", amount: 20_000_000n }] });
  });

  it("replaces the key with the recovery key as the only signer and fee payer", async () => {
    const { chain, calls } = await ledger();
    await swapPasskey(chain, file, { credentialId: Uint8Array.of(7), publicKey: new Uint8Array(65).fill(4) });
    expect(calls).toHaveLength(1);
    const [c] = calls;
    expect(c).toMatchObject({ contractId: ACCOUNT, method: "rotate_passkey" });
    expect(c!.source.publicKey()).toBe(key.address);
    expect(c!.feeBump).toBeUndefined();
    const signer = c!.signers![ACCOUNT] as { kind: string; delegates: Keypair[] };
    expect([signer.kind, ...signer.delegates.map((d) => d.publicKey())]).toEqual(["delegates", key.address]);
  });

  it("moves every token, signed by the new passkey", async () => {
    const { chain, calls } = await ledger({ balances: { [TESTNET.eurcSac]: 20_000_000n, [TESTNET.nativeSac]: 5n } });
    const steps: string[] = [];
    const r = await moveMoney(chain, file, to, (s) => steps.push(s));
    expect(steps).toEqual(["Replacing the lost key", "Sending EURC", "Sending XLM"]);
    expect(calls.map((c) => c.method)).toEqual(["rotate_passkey", "transfer", "transfer"]);
    expect(native(calls[1]!.args)).toEqual([ACCOUNT, to, 20_000_000n]);
    expect(calls[1]!.signers![ACCOUNT]).toMatchObject({ kind: "passkey" });
    expect(r.sent.map((s) => s.symbol)).toEqual(["EURC", "XLM"]);
    expect(r.failed).toEqual([]);
  });

  it("sends what the address can take and says why the rest stays", async () => {
    const { chain, calls } = await ledger({ balances: { [TESTNET.eurcSac]: 1n, [TESTNET.nativeSac]: 5n }, refuse: [TESTNET.eurcSac] });
    const r = await moveMoney(chain, file, to);
    expect(r.sent.map((s) => s.symbol)).toEqual(["XLM"]);
    expect(r.failed).toMatchObject([{ symbol: "EURC", reason: expect.stringContaining("no trustline") }]);
    expect(calls).toHaveLength(2);
  });

  it("reports a transfer that failed after the key was replaced", async () => {
    const { chain } = await ledger({ balances: { [TESTNET.nativeSac]: 5n }, failSend: [TESTNET.nativeSac] });
    expect(await moveMoney(chain, file, to)).toMatchObject({ sent: [], failed: [{ symbol: "XLM", reason: "the network is busy" }] });
  });

  it.each<[string, Parameters<typeof ledger>[0], Partial<RecoveryFile>, string, RegExp]>([
    ["an address that takes nothing", { balances: { [TESTNET.nativeSac]: 5n }, refuse: [TESTNET.nativeSac] }, {}, to, /cannot receive this money/],
    ["an empty account", {}, {}, to, /holds no money/],
    ["a wrong address", {}, {}, "GABC", /starts with G or C/],
    ["the account itself", {}, {}, ACCOUNT, /the account itself/],
    ["a key of another account", { guardian: to, balances: { [TESTNET.nativeSac]: 5n } }, {}, to, /does not listen to the recovery key/],
    ["an account without a guardian", { guardian: null, balances: { [TESTNET.nativeSac]: 5n } }, {}, to, /does not listen to the recovery key/],
    ["another website", { rpId: "elsewhere.example", balances: { [TESTNET.nativeSac]: 5n } }, {}, to, /not pinned to paidmark\.local/],
    ["another network", { balances: { [TESTNET.nativeSac]: 5n } }, { networkPassphrase: "Public Global Stellar Network ; September 2015" }, to, /another Stellar network/],
    ["a file with a code", { balances: { [TESTNET.nativeSac]: 5n } }, { recoveryKey: undefined, recoveryCode: "ab".repeat(16) }, to, /not a key of your own/],
  ])("leaves the lost key alone for %s", async (_name, state, change, target, message) => {
    const { chain, calls } = await ledger(state);
    await expect(moveMoney(chain, { ...file, ...change }, target)).rejects.toThrow(message);
    expect(calls).toEqual([]);
  });
});
