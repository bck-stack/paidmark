import { describe, expect, it } from "vitest";
import { Keypair, scValToNative, scv, type Deployment, type xdr } from "@waybill/sdk";
import { CANCEL_CODE_HEX_LEN, RECOVERY_CODE_HEX_LEN, deriveCancelCode, recoveryCodeFor, verifyCancelCode, verifyRecoveryCode } from "../src/guardian.js";
import { LiveService } from "../src/service.js";
import { parseTransferEvent, sumInvoiceTransfers, type ContractEventLike } from "../src/transfers.js";
import { HttpError } from "../src/types.js";
import {
  DEMO_USDC_CAP_STROOPS,
  USDC_PURCHASE_BUFFER_STROOPS,
  amountToStroops,
  boundedSendMax,
  cheapestXlmPath,
  planUsdcPurchase,
  stroopsToAmount,
} from "../src/usdc.js";

const ESCROW = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";
const ACCOUNT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const E7 = 10_000_000n;

const codeOf = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
    return "resolved";
  } catch (e) {
    return e instanceof HttpError ? e.code : String(e);
  }
};

describe("guardian recovery codes", () => {
  const seed = Keypair.random().rawSecretKey();

  it("are 32 hex characters, deterministic and unique per account and seed", () => {
    const a = recoveryCodeFor(seed, ACCOUNT);
    expect(a).toMatch(new RegExp(`^[0-9a-f]{${RECOVERY_CODE_HEX_LEN}}$`));
    expect(recoveryCodeFor(seed, ACCOUNT)).toBe(a);
    expect(recoveryCodeFor(seed, ESCROW)).not.toBe(a);
    expect(recoveryCodeFor(Keypair.random().rawSecretKey(), ACCOUNT)).not.toBe(a);
  });

  it("verify accepts the right code (any case, trimmed) and rejects others", () => {
    const code = recoveryCodeFor(seed, ACCOUNT);
    expect(verifyRecoveryCode(seed, ACCOUNT, code)).toBe(true);
    expect(verifyRecoveryCode(seed, ACCOUNT, ` ${code.toUpperCase()} `)).toBe(true);
    expect(verifyRecoveryCode(seed, ESCROW, code)).toBe(false);
    expect(verifyRecoveryCode(seed, ACCOUNT, code.slice(0, -1))).toBe(false);
    expect(verifyRecoveryCode(seed, ACCOUNT, "")).toBe(false);
    expect(verifyRecoveryCode(seed, ACCOUNT, "0".repeat(32))).toBe(false);
  });
});

describe("invoice cancel codes", () => {
  const seed = Keypair.random().rawSecretKey();

  it("are 32 hex characters of HMAC-SHA256(seed, domain || invoice id), unique per invoice and seed", async () => {
    const { createHmac } = await import("node:crypto");
    const a = deriveCancelCode(seed, 1010);
    expect(a).toMatch(new RegExp(`^[0-9a-f]{${CANCEL_CODE_HEX_LEN}}$`));
    expect(a).toBe(createHmac("sha256", seed).update("waybill-invoice-cancel-v1|1010").digest("hex").slice(0, 32));
    expect(deriveCancelCode(seed, "1010")).toBe(a);
    expect(deriveCancelCode(seed, 1011)).not.toBe(a);
    expect(deriveCancelCode(Keypair.random().rawSecretKey(), 1010)).not.toBe(a);
    // Domain-separated from guardian recovery codes.
    expect(recoveryCodeFor(seed, "1010")).not.toBe(a);
  });

  it("verify accepts the right code (any case, trimmed) and rejects missing, short, foreign and other-invoice codes", () => {
    const code = deriveCancelCode(seed, 1010);
    expect(verifyCancelCode(seed, 1010, code)).toBe(true);
    expect(verifyCancelCode(seed, 1010, ` ${code.toUpperCase()} `)).toBe(true);
    expect(verifyCancelCode(seed, 1011, code)).toBe(false);
    expect(verifyCancelCode(seed, 1010, code.slice(0, -1))).toBe(false);
    expect(verifyCancelCode(seed, 1010, "")).toBe(false);
    expect(verifyCancelCode(seed, 1010, undefined)).toBe(false);
    expect(verifyCancelCode(seed, 1010, null)).toBe(false);
    expect(verifyCancelCode(seed, 1010, "0".repeat(32))).toBe(false);
  });
});

describe("live USDC funding plan", () => {
  it("converts Horizon amounts and stroops both ways", () => {
    expect(amountToStroops("25")).toBe(250_000_000n);
    expect(amountToStroops("0.0000001")).toBe(1n);
    expect(amountToStroops("12.5")).toBe(125_000_000n);
    expect(stroopsToAmount(250_000_000n)).toBe("25.0000000");
    expect(stroopsToAmount(1n)).toBe("0.0000001");
    expect(() => amountToStroops("1,000")).toThrow();
    expect(() => stroopsToAmount(-1n)).toThrow();
  });

  it("buys the shortfall plus a 0.5 USDC buffer, never above the 25 USDC cap", () => {
    expect(planUsdcPurchase(0n, 0n)).toBe(0n);
    expect(planUsdcPurchase(10n * E7, 12n * E7)).toBe(0n);
    expect(planUsdcPurchase(10n * E7, 4n * E7)).toBe(6n * E7 + USDC_PURCHASE_BUFFER_STROOPS);
    expect(planUsdcPurchase(DEMO_USDC_CAP_STROOPS, 0n)).toBe(DEMO_USDC_CAP_STROOPS);
    expect(planUsdcPurchase(DEMO_USDC_CAP_STROOPS - 1n, 0n)).toBe(DEMO_USDC_CAP_STROOPS);
  });

  it("refuses a funding above 25 USDC with UsdcDemoCapExceeded (409)", () => {
    try {
      planUsdcPurchase(DEMO_USDC_CAP_STROOPS + 1n, 0n);
      throw new Error("not rejected");
    } catch (e) {
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).status).toBe(409);
      expect((e as HttpError).code).toBe("UsdcDemoCapExceeded");
    }
  });

  it("bounds sendMax at the path quote plus 5%, refusing more than 1,000 XLM", () => {
    expect(boundedSendMax("100")).toBe("105.0000000");
    expect(boundedSendMax("0.0000001")).toBe("0.0000002");
    expect(() => boundedSendMax("990")).toThrow(HttpError);
    expect(() => boundedSendMax("0")).toThrow(HttpError);
  });

  it("picks the cheapest XLM-sourced Horizon path", () => {
    const best = cheapestXlmPath([
      { source_amount: "260.1", source_asset_type: "native", path: [] },
      { source_amount: "10", source_asset_type: "credit_alphanum4", path: [] },
      { source_amount: "248.7", source_asset_type: "native", path: [{ asset_type: "native" }] },
    ]);
    expect(best?.source_amount).toBe("248.7");
    expect(cheapestXlmPath([])).toBeNull();
  });
});

describe("direct W... transfer verification", () => {
  const payer = Keypair.random().publicKey();
  const mallory = Keypair.random().publicKey();
  const mapData = (amount: bigint, muxedId: bigint): xdr.ScVal =>
    scv.struct({ amount: scv.i128(amount), to_muxed_id: scv.u64(muxedId) });
  const ev = (from: string, to: string, value: xdr.ScVal, txHash = "aa"): ContractEventLike => ({
    topic: [scv.symbol("transfer"), scv.address(from), scv.address(to), scv.string("native")],
    value,
    txHash,
    ledger: 10,
  });

  it("parses CAP-67 transfer events with and without to_muxed_id", () => {
    expect(parseTransferEvent(ev(payer, ESCROW, mapData(5n, 1007n)))).toMatchObject({ from: payer, to: ESCROW, amount: 5n, toMuxedId: "1007" });
    expect(parseTransferEvent(ev(payer, ESCROW, scv.i128(9n)))).toMatchObject({ amount: 9n, toMuxedId: null });
    expect(parseTransferEvent({ ...ev(payer, ESCROW, scv.i128(9n)), topic: [scv.symbol("mint"), scv.address(payer), scv.address(ESCROW)] })).toBeNull();
    expect(parseTransferEvent({ ...ev(payer, ESCROW, scv.i128(9n)), topic: [scv.symbol("transfer")] })).toBeNull();
  });

  it("only counts the claimed payer's transfers tagged with this invoice's muxed id", () => {
    const events = [
      ev(payer, ESCROW, mapData(600n, 1007n), "t1"),
      ev(payer, ESCROW, mapData(400n, 1007n), "t2"),
      ev(payer, ESCROW, mapData(999n, 1008n), "other-invoice"),
      ev(payer, ESCROW, scv.i128(999n), "no-muxed-id"),
      ev(mallory, ESCROW, mapData(5_000n, 1007n), "mallory"),
      ev(payer, ACCOUNT, mapData(999n, 1007n), "other-contract"),
    ];
    const s = sumInvoiceTransfers(events, { from: payer, escrow: ESCROW, invoiceId: 1007 });
    expect(s.totalStroops).toBe(1_000n);
    expect(s.txHashes.sort()).toEqual(["t1", "t2"]);
    expect(sumInvoiceTransfers(events, { from: mallory, escrow: ESCROW, invoiceId: 1008 }).totalStroops).toBe(0n);
  });
});

/* ------------------------------------------------------------------ */
/* LiveService with a stubbed chain (no network)                       */
/* ------------------------------------------------------------------ */

const deployment = {
  project: "waybill",
  network: "testnet",
  protocolVersion: 30,
  networkPassphrase: "Test SDF Network ; September 2015",
  rpcUrl: "https://soroban-testnet.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
  contracts: {
    fxGuard: { contractId: ESCROW },
    accountFactory: { contractId: "CCMKHMRFC367TWH7EDCDQD4RP3L5JXOQMSX64LOEGYWJ2JQTKTOBGLPG" },
    escrow: { contractId: ESCROW },
    passkeyAccount: { wasmHash: "00" },
  },
  references: { nativeXlmSac: ACCOUNT, usdcSac: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA" },
  accounts: {},
  invoices: [],
  proofs: [],
} as unknown as Deployment;

interface Relayed {
  contractId: string;
  method: string;
  signers: Record<string, unknown>;
}

interface Read {
  contractId: string;
  method: string;
  args: xdr.ScVal[];
}

function harness(signer: { guardian: string | null; rp_id_hash?: string | null }, opts: { arbiter?: string; reconciled?: string[] } = {}) {
  const sponsor = Keypair.random();
  const channel = Keypair.random();
  const svc = new LiveService({ deployment, sponsorSecret: sponsor.secret(), channelSecret: channel.secret(), log: () => undefined });
  const relayed: Relayed[] = [];
  const reads: Read[] = [];
  const s = svc as unknown as Record<string, unknown>;
  s.relay = async (contractId: string, method: string, _args: unknown[], signers: Record<string, unknown> = {}) => {
    relayed.push({ contractId, method, signers });
    const returnValue = method === "deploy_passkey_account" ? ACCOUNT : method === "rotate_passkey" ? { rotation_count: 1 } : method === "cancel_invoice" ? "891833334" : { funded_amount: "10", funding_method: "DirectReconcile", locked_fx_rate_e7: "1" };
    return { hash: "ab".repeat(32), ledger: 1, returnValue, cpuInstructions: 9, checkAuthCpuInstructions: 0, feeBumped: true, feeSource: sponsor.publicKey(), feeChargedStroops: 100, explorerUrl: "x" };
  };
  (svc.chain as unknown as Record<string, unknown>).read = async (contractId: string, method: string, args: xdr.ScVal[] = []) => {
    reads.push({ contractId, method, args });
    if (method === "get_account") return { value: null, cpuInstructions: 1 };
    if (method === "get_config") return { value: { admin: "G", fx_guard: ESCROW, arbiter: opts.arbiter ?? sponsor.publicKey() }, cpuInstructions: 1 };
    if (method === "get_reconciled_tx") {
      const hex = Buffer.from(scValToNative(args[0]!) as Uint8Array).toString("hex");
      return { value: opts.reconciled?.includes(hex) ? 1010 : null, cpuInstructions: 1 };
    }
    if (method === "get_signer") {
      return {
        value: { credential_id: "0102", public_key: "04" + "ab".repeat(64), rp_id_hash: signer.rp_id_hash ?? null, guardian: signer.guardian === "SPONSOR" ? sponsor.publicKey() : signer.guardian, auth_count: 0, rotation_count: 0, created_ledger: 5 },
        cpuInstructions: 1,
      };
    }
    return { value: null, cpuInstructions: 1 };
  };
  return { svc, sponsor, channel, relayed, reads, s };
}

describe("LiveService CAP-71 guardian recovery", () => {
  const newPk = "04" + "cd".repeat(64);

  it("deploys with the API sponsor as guardian and returns a recovery code that unlocks rotate_passkey", async () => {
    const h = harness({ guardian: "SPONSOR" });
    const dep = await h.svc.deployPasskey({ credentialIdHex: "0102", publicKeyHex65: "04" + "ab".repeat(64), fundTestXlm: false, enableGuardian: true });
    expect(dep).toMatchObject({ accountAddress: ACCOUNT, guardian: h.sponsor.publicKey(), guardianIsApiSponsor: true });
    expect(dep.recoveryCode).toMatch(/^[0-9a-f]{32}$/);
    expect(h.relayed[0]?.method).toBe("deploy_passkey_account");

    const r = await h.svc.rotatePasskey({ accountId: ACCOUNT, newCredentialId: "A1B2", newPublicKey: newPk, recoveryCode: dep.recoveryCode! });
    expect(r).toMatchObject({ accountId: ACCOUNT, newCredentialId: "a1b2", oldCredentialId: "0102", guardian: h.sponsor.publicKey(), rotationCount: 1, feeBumped: true });
    const call = h.relayed.at(-1)!;
    expect(call.contractId).toBe(ACCOUNT);
    expect(call.method).toBe("rotate_passkey");
    // Authorized by the guardian through CAP-71 delegation, not by a passkey.
    const auth = call.signers[ACCOUNT] as { kind: string; delegates: Keypair[] };
    expect(auth.kind).toBe("delegates");
    expect(auth.delegates.map((d) => d.publicKey())).toEqual([h.sponsor.publicKey()]);
  });

  it("deploys without a guardian unless asked, and never hands out a recovery code then", async () => {
    const h = harness({ guardian: null });
    const dep = await h.svc.deployPasskey({ credentialIdHex: "0102", publicKeyHex65: "04" + "ab".repeat(64), fundTestXlm: false });
    expect(dep).toMatchObject({ guardian: null, guardianIsApiSponsor: false, recoveryCode: null });
  });

  it("never returns a recovery code for an account that already existed", async () => {
    const h = harness({ guardian: "SPONSOR" });
    const read = (h.svc.chain as unknown as Record<string, (id: string, m: string) => Promise<unknown>>).read!;
    (h.svc.chain as unknown as Record<string, unknown>).read = async (id: string, m: string) => (m === "get_account" ? { value: ACCOUNT, cpuInstructions: 1 } : read(id, m));
    const dep = await h.svc.deployPasskey({ credentialIdHex: "0102", publicKeyHex65: "04" + "ab".repeat(64), fundTestXlm: false, enableGuardian: true });
    expect(dep).toMatchObject({ alreadyExisted: true, guardianIsApiSponsor: true, recoveryCode: null });
    expect(h.relayed).toHaveLength(0);
  });

  it("looks accounts up by (credential_id, public_key, guardian, rp_id_hash), matching the factory salt", async () => {
    const h = harness({ guardian: "SPONSOR" });
    await h.svc.deployPasskey({ credentialIdHex: "0102", publicKeyHex65: "04" + "ab".repeat(64), fundTestXlm: false, enableGuardian: true, rpId: "localhost" });
    const lookup = h.reads.find((r) => r.method === "get_account")!;
    expect(lookup.args).toHaveLength(4);
    expect(scValToNative(lookup.args[2]!)).toBe(h.sponsor.publicKey());
    // sha256("localhost")
    expect(Buffer.from(scValToNative(lookup.args[3]!) as Uint8Array).toString("hex")).toBe("49960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d9763");
    expect(h.relayed[0]?.method).toBe("deploy_passkey_account");
  });

  it("refuses with 409 when an existing account's guardian or RP ID hash differs from the request", async () => {
    const squatted = (signer: { guardian: string | null; rp_id_hash?: string | null }) => {
      const h = harness(signer);
      const read = (h.svc.chain as unknown as Record<string, (id: string, m: string, a?: unknown) => Promise<unknown>>).read!;
      (h.svc.chain as unknown as Record<string, unknown>).read = async (id: string, m: string, a?: unknown) =>
        m === "get_account" ? { value: ACCOUNT, cpuInstructions: 1 } : read(id, m, a);
      return h;
    };
    const attacker = squatted({ guardian: Keypair.random().publicKey() });
    expect(await codeOf(attacker.svc.deployPasskey({ credentialIdHex: "0102", publicKeyHex65: "04" + "ab".repeat(64), fundTestXlm: false, enableGuardian: true }))).toBe("AccountParamsMismatch");
    const wrongRp = squatted({ guardian: null, rp_id_hash: "11".repeat(32) });
    expect(await codeOf(wrongRp.svc.deployPasskey({ credentialIdHex: "0102", publicKeyHex65: "04" + "ab".repeat(64), fundTestXlm: false, rpId: "localhost" }))).toBe("AccountParamsMismatch");
    expect(attacker.relayed).toHaveLength(0);
    expect(wrongRp.relayed).toHaveLength(0);
  });

  it("refuses rotation with a wrong code, without a guardian, with a foreign guardian or a different RP ID", async () => {
    const ok = harness({ guardian: "SPONSOR", rp_id_hash: "49960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d9763" });
    const base = { accountId: ACCOUNT, newCredentialId: "a1", newPublicKey: newPk };
    expect(await codeOf(ok.svc.rotatePasskey({ ...base, recoveryCode: "0".repeat(32) }))).toBe("InvalidRecoveryCode");
    const code = recoveryCodeFor(ok.sponsor.rawSecretKey(), ACCOUNT);
    expect(await codeOf(ok.svc.rotatePasskey({ ...base, recoveryCode: code, newRpId: "waybill-login.evil" }))).toBe("RpIdMismatch");
    expect(await codeOf(ok.svc.rotatePasskey({ ...base, newPublicKey: "04" + "ab".repeat(64), recoveryCode: code }))).toBe("SameKey");
    expect(ok.relayed).toHaveLength(0);
    // sha256("localhost") is the pinned hash above, so the same RP ID passes.
    expect(await codeOf(ok.svc.rotatePasskey({ ...base, recoveryCode: code, newRpId: "localhost" }))).toBe("resolved");

    const none = harness({ guardian: null });
    expect(await codeOf(none.svc.rotatePasskey({ ...base, recoveryCode: code }))).toBe("NoGuardian");
    const foreign = harness({ guardian: Keypair.random().publicKey() });
    expect(await codeOf(foreign.svc.rotatePasskey({ ...base, recoveryCode: recoveryCodeFor(foreign.sponsor.rawSecretKey(), ACCOUNT) }))).toBe("GuardianNotManaged");
  });
});

describe("LiveService arbiter reconcile and cancel authorization", () => {
  const invoice = (over: Record<string, unknown>) => ({
    id: "1010",
    creator: "",
    payer: null,
    status: "Draft",
    pay_symbol: "XLM",
    pay_token: ACCOUNT,
    created_ledger: 100,
    ...over,
  });
  const transferEvents = (from: string, txHashes: string[], muxedId = 1010n) => ({
    getLatestLedger: async () => ({ sequence: 500 }),
    getEvents: async () => ({
      events: txHashes.map((txHash) => ({
        topic: [scv.symbol("transfer"), scv.address(from), scv.address(ESCROW), scv.string("native")],
        value: scv.struct({ amount: scv.i128(1000n), to_muxed_id: scv.u64(muxedId) }),
        txHash,
        ledger: 120,
      })),
      cursor: "",
    }),
  });

  it("refuses a payer whose transfer to W... it cannot find (403 PayerNotVerified), bound or not", async () => {
    const h = harness({ guardian: null });
    h.s.liveQuote = async () => ({ pay_amount_stroops: "1000" });
    (h.svc.chain as unknown as Record<string, unknown>).server = transferEvents(Keypair.random().publicKey(), []);
    const mallory = Keypair.random().publicKey();
    h.s.readInvoice = async () => invoice({ creator: h.channel.publicKey() });
    expect(await codeOf(h.svc.reconcile(1010, { mode: "already-sent", payer: mallory }))).toBe("PayerNotVerified");
    h.s.readInvoice = async () => invoice({ creator: mallory, payer: mallory });
    expect(await codeOf(h.svc.reconcile(1010, { mode: "already-sent" }))).toBe("PayerNotVerified");
    expect(h.relayed).toHaveLength(0);
  });

  it("Mallory's self-bound invoice cannot claim a victim's deposit: events tagged with another invoice do not count", async () => {
    const h = harness({ guardian: null });
    const mallory = Keypair.random().publicKey();
    h.s.readInvoice = async () => invoice({ creator: mallory, payer: mallory });
    h.s.liveQuote = async () => ({ pay_amount_stroops: "1000" });
    // Mallory's own transfer went to the victim's W... (muxed id 1009), and
    // the victim's transfer is not from Mallory.
    (h.svc.chain as unknown as Record<string, unknown>).server = transferEvents(mallory, ["ee".repeat(32)], 1009n);
    expect(await codeOf(h.svc.reconcile(1010, { mode: "already-sent" }))).toBe("PayerNotVerified");
    expect(h.relayed).toHaveLength(0);
  });

  it("signs as the escrow arbiter (sponsor) with the verified transfer's hash as tx_ref, for any creator", async () => {
    const h = harness({ guardian: null });
    const payer = Keypair.random().publicKey();
    h.s.readInvoice = async () => invoice({ creator: Keypair.random().publicKey() });
    h.s.liveQuote = async () => ({ pay_amount_stroops: "1000" });
    (h.svc.chain as unknown as Record<string, unknown>).server = transferEvents(payer, ["cd".repeat(32)]);
    const r = await h.svc.reconcile(1010, { mode: "already-sent", payer });
    expect(r.payer).toBe(payer);
    expect(r.txRef).toBe("cd".repeat(32));
    const call = h.relayed.at(-1)!;
    expect(call.method).toBe("reconcile_direct_muxed_deposit");
    expect(Object.keys(call.signers)).toEqual([h.sponsor.publicKey()]);
    const sim = h.reads.find((x) => x.method === "reconcile_direct_muxed_deposit")!;
    expect(sim.args).toHaveLength(3);
    expect(Buffer.from(scValToNative(sim.args[2]!) as Uint8Array).toString("hex")).toBe("cd".repeat(32));
  });

  it("skips already reconciled transfers and answers 409 TxAlreadyReconciled when none is left", async () => {
    const payer = Keypair.random().publicKey();
    const used = "aa".repeat(32);
    const fresh = "bb".repeat(32);
    const h = harness({ guardian: null }, { reconciled: [used] });
    h.s.readInvoice = async () => invoice({ payer });
    h.s.liveQuote = async () => ({ pay_amount_stroops: "1000" });
    (h.svc.chain as unknown as Record<string, unknown>).server = transferEvents(payer, [used, fresh]);
    expect((await h.svc.reconcile(1010, { mode: "already-sent" })).txRef).toBe(fresh);
    const all = harness({ guardian: null }, { reconciled: [used] });
    all.s.readInvoice = async () => invoice({ payer });
    all.s.liveQuote = async () => ({ pay_amount_stroops: "1000" });
    (all.svc.chain as unknown as Record<string, unknown>).server = transferEvents(payer, [used]);
    expect(await codeOf(all.svc.reconcile(1010, { mode: "already-sent" }))).toBe("TxAlreadyReconciled");
    expect(all.relayed).toHaveLength(0);
  });

  it("refuses with ArbiterNotManaged when the escrow arbiter is not this API's sponsor", async () => {
    const h = harness({ guardian: null }, { arbiter: Keypair.random().publicKey() });
    h.s.readInvoice = async () => invoice({ payer: Keypair.random().publicKey() });
    expect(await codeOf(h.svc.reconcile(1010, { mode: "already-sent" }))).toBe("ArbiterNotManaged");
    expect(h.relayed).toHaveLength(0);
  });

  it("cancel_invoice only for open invoices this API created", async () => {
    const h = harness({ guardian: null });
    const code = deriveCancelCode(h.channel.rawSecretKey(), 1010);
    h.s.readInvoice = async () => invoice({ creator: h.channel.publicKey(), status: "Funded", payer: ACCOUNT });
    expect(await h.svc.cancel(1010, code)).toMatchObject({ invoiceId: 1010, status: "Refunded", refundedStroops: "891833334", payer: ACCOUNT });
    expect(h.relayed.at(-1)?.method).toBe("cancel_invoice");
    h.s.readInvoice = async () => invoice({ creator: h.channel.publicKey(), status: "Completed" });
    expect(await codeOf(h.svc.cancel(1010, code))).toBe("InvalidInvoiceState");
    h.s.readInvoice = async () => invoice({ creator: Keypair.random().publicKey(), status: "Funded" });
    expect(await codeOf(h.svc.cancel(1010, code))).toBe("Unauthorized");
  });

  it("cancel_invoice needs the per-invoice HMAC cancel code: missing or wrong is 403 InvalidCancelCode, nothing relayed", async () => {
    const h = harness({ guardian: null });
    let reads = 0;
    h.s.readInvoice = async () => {
      reads++;
      return invoice({ creator: h.channel.publicKey(), status: "Funded", payer: ACCOUNT });
    };
    const other = Keypair.random().rawSecretKey();
    for (const bad of [undefined, "", "0".repeat(32), deriveCancelCode(h.channel.rawSecretKey(), 1011), deriveCancelCode(other, 1010), deriveCancelCode(h.sponsor.rawSecretKey(), 1010)]) {
      expect(await codeOf(h.svc.cancel(1010, bad))).toBe("InvalidCancelCode");
      expect(await codeOf(h.svc.refund(1010, true, bad))).toBe("InvalidCancelCode");
    }
    expect(reads).toBe(0);
    expect(h.relayed).toHaveLength(0);
    const r = await h.svc.refund(1010, true, deriveCancelCode(h.channel.rawSecretKey(), 1010).toUpperCase());
    expect(r.executed).toMatchObject({ refundedStroops: "891833334" });
    expect(h.relayed.map((x) => x.method)).toEqual(["cancel_invoice"]);
  });

  it("refund simulation (execute: false) needs no cancel code and relays nothing", async () => {
    const h = harness({ guardian: null });
    h.s.readInvoice = async () => invoice({ creator: h.channel.publicKey(), status: "Funded" });
    const r = await h.svc.refund(1010, false);
    expect(r.executed).toBeNull();
    expect(h.relayed).toHaveLength(0);
  });

  it("showcase #1003 (created by the deployer) cannot be cancelled: no code is 403, and even a valid HMAC is 403 Unauthorized", async () => {
    const h = harness({ guardian: null });
    h.s.readInvoice = async () => invoice({ id: "1003", creator: Keypair.random().publicKey(), status: "Funded", payer: ACCOUNT });
    expect(await codeOf(h.svc.cancel(1003, undefined))).toBe("InvalidCancelCode");
    expect(await codeOf(h.svc.cancel(1003, deriveCancelCode(h.channel.rawSecretKey(), 1003)))).toBe("Unauthorized");
    expect(h.relayed).toHaveLength(0);
  });

  it("createInvoice returns the invoice's cancel code (HMAC of the channel seed, distinct from recovery codes)", async () => {
    const h = harness({ guardian: null });
    const s = h.s;
    const prevRelay = s.relay as (...a: unknown[]) => Promise<Record<string, unknown>>;
    s.relay = async (...a: unknown[]) => ({ ...(await prevRelay(...a)), returnValue: 1012n });
    s.liveQuote = async () => ({ pay_amount_stroops: "1000" });
    const c = await h.svc.createInvoice({ reference: "R", currency: "EUR", amount: "25", pay: "XLM", slippageBps: 150, expiryDays: 30, milestones: [{ label: "All", bps: 10_000 }], splits: [{ recipient: ACCOUNT, bps: 10_000 }] });
    expect(c.invoiceId).toBe(1012);
    expect(c.cancelCode).toBe(deriveCancelCode(h.channel.rawSecretKey(), 1012));
    expect(c.cancelCode).toMatch(/^[0-9a-f]{32}$/);
    expect(c.cancelCode).not.toBe(recoveryCodeFor(h.channel.rawSecretKey(), "1012"));
    expect(c.cancelCode).not.toBe(deriveCancelCode(h.sponsor.rawSecretKey(), 1012));
  });
});

describe("LiveService contractor review window", () => {
  const funded = (splits: { recipient: string; bps: number }[], payer: string | null = ACCOUNT) => ({
    id: "1011",
    creator: "",
    payer,
    status: "Funded",
    milestones: [{ label: "a", bps: 5000 }, { label: "b", bps: 5000 }],
    released: [true, false],
    splits,
  });

  it("deliver and dispute need a passkey signer in the right role and an open milestone", async () => {
    const h = harness({ guardian: null });
    h.s.readInvoice = async () => funded([{ recipient: Keypair.random().publicKey(), bps: 10_000 }]);
    // A G... lead contractor cannot sign through the passkey flow.
    expect(await codeOf(h.svc.milestonePrepare(1011, 1, "deliver"))).toBe("Unauthorized");
    expect(await codeOf(h.svc.milestonePrepare(1011, 0, "deliver"))).toBe("MilestoneAlreadyReleased");
    expect(await codeOf(h.svc.milestonePrepare(1011, 4, "dispute"))).toBe("InvalidMilestoneIndex");
    h.s.readInvoice = async () => ({ ...funded([]), status: "Draft" });
    expect(await codeOf(h.svc.milestonePrepare(1011, 1, "dispute"))).toBe("InvalidInvoiceState");
  });

  it("prepares mark_milestone_delivered for the lead contractor passkey account", async () => {
    const h = harness({ guardian: null });
    h.s.readInvoice = async () => funded([{ recipient: ACCOUNT, bps: 10_000 }]);
    let prepared: { method?: string; signer?: string } = {};
    (h.svc.chain as unknown as Record<string, unknown>).prepareInvoke = async (o: { method: string }, signer: string) => {
      prepared = { method: o.method, signer };
      return { payload: new Uint8Array(32), validUntil: 9 };
    };
    const r = await h.svc.milestonePrepare(1011, 1, "deliver");
    expect(prepared).toEqual({ method: "mark_milestone_delivered", signer: ACCOUNT });
    expect(r).toMatchObject({ signer: ACCOUNT, action: "mark_milestone_delivered(1011)" });
  });

  it("claim simulates first and maps a contract rejection to 422 with its error name", async () => {
    const h = harness({ guardian: null });
    h.s.readInvoice = async () => funded([{ recipient: ACCOUNT, bps: 10_000 }]);
    const { WaybillContractError } = await import("@waybill/sdk");
    const read = (h.svc.chain as unknown as Record<string, (id: string, m: string, a?: unknown) => Promise<unknown>>).read!;
    (h.svc.chain as unknown as Record<string, unknown>).read = async (id: string, m: string, a?: unknown) => {
      if (m === "claim_milestone_after_review") throw new WaybillContractError("HostError: Error(Contract, #29)");
      return read(id, m, a);
    };
    expect(await codeOf(h.svc.claimMilestone(1011, 1))).toBe("MilestonePendingReview");
    expect(h.relayed).toHaveLength(0);
    (h.svc.chain as unknown as Record<string, unknown>).read = read;
    await h.svc.claimMilestone(1011, 1);
    expect(h.relayed.at(-1)?.method).toBe("claim_milestone_after_review");
    expect(h.relayed.at(-1)?.signers).toEqual({});
  });
});