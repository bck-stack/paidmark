import { describe, expect, it } from "vitest";
import { Keypair, PaidmarkContractError, offerSeal, scValToNative, scv, type Deployment, type xdr } from "@paidmark/sdk";
import { CANCEL_CODE_HEX_LEN, RECOVERY_CODE_HEX_LEN, deriveCancelCode, recoveryCodeFor, verifyCancelCode, verifyRecoveryCode } from "../src/guardian.js";
import { MemoryStore } from "../src/delivery.js";
import { OfferDesk } from "../src/offer-desk.js";
import { LiveService, excessRefFor } from "../src/service.js";
import { groupInvoiceTransfers, owedToPayer, parseTransferEvent, type ContractEventLike } from "../src/transfers.js";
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
    expect(a).toBe(createHmac("sha256", seed).update("paidmark-invoice-cancel-v1|1010").digest("hex").slice(0, 32));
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
    const rows = groupInvoiceTransfers(events, { from: payer, escrow: ESCROW, invoiceId: 1007 });
    expect(rows.map((r) => [r.txHash, r.amountStroops])).toEqual([["t1", 600n], ["t2", 400n]]);
    expect(groupInvoiceTransfers(events, { from: mallory, escrow: ESCROW, invoiceId: 1008 })).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* LiveService with a stubbed chain (no network)                       */
/* ------------------------------------------------------------------ */

const deployment = {
  project: "paidmark",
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

function harness(
  signer: { guardian: string | null; rp_id_hash?: string | null },
  opts: { recovery?: { credential_id: string; public_key: string; ready_at: string }; arbiter?: string; reconciled?: string[]; refunded?: string[]; unallocated?: string; reconcileOk?: boolean; locks?: string } = {},
) {
  const sponsor = Keypair.random();
  const channel = Keypair.random();
  const arbiter = Keypair.random();
  const guardian = Keypair.random();
  const svc = new LiveService({
    deployment,
    sponsorSecret: sponsor.secret(),
    channelSecret: channel.secret(),
    arbiterSecret: arbiter.secret(),
    guardianSecret: guardian.secret(),
    log: () => undefined,
  });
  const relayed: Relayed[] = [];
  const reads: Read[] = [];
  const s = svc as unknown as Record<string, unknown>;
  s.relay = async (contractId: string, method: string, _args: unknown[], signers: Record<string, unknown> = {}) => {
    relayed.push({ contractId, method, signers });
    const returnValue = method === "deploy_passkey_account" ? ACCOUNT : method === "propose_recovery" ? "1800000000" : method === "finish_recovery" ? { rotation_count: 1 } : method === "cancel_invoice" ? "891833334" : { funded_amount: "10", funding_method: "DirectReconcile", locked_fx_rate_e7: "1" };
    return { hash: "ab".repeat(32), ledger: 1, returnValue, cpuInstructions: 9, checkAuthCpuInstructions: 0, feeBumped: true, feeSource: sponsor.publicKey(), feeChargedStroops: 100, explorerUrl: "x" };
  };
  (svc.chain as unknown as Record<string, unknown>).read = async (contractId: string, method: string, args: xdr.ScVal[] = []) => {
    reads.push({ contractId, method, args });
    if (method === "get_account") return { value: null, cpuInstructions: 1 };
    if (method === "get_config") return { value: { admin: "G", fx_guard: ESCROW, arbiter: opts.arbiter ?? arbiter.publicKey() }, cpuInstructions: 1 };
    if (method === "get_reconciled_tx") {
      const hex = Buffer.from(scValToNative(args[0]!) as Uint8Array).toString("hex");
      return { value: opts.reconciled?.includes(hex) ? 1010 : opts.refunded?.includes(hex) ? 0 : null, cpuInstructions: 1 };
    }
    if (method === "predict_address") return { value: ACCOUNT, cpuInstructions: 1 };
    if (method === "unallocated_balance") return { value: opts.unallocated ?? "0", cpuInstructions: 1 };
    if (method === "reconcile_direct_muxed_deposit" && opts.reconcileOk === false) {
      const { PaidmarkContractError } = await import("@paidmark/sdk");
      throw new PaidmarkContractError("HostError: Error(Contract, #15)");
    }
    if (method === "reconcile_direct_muxed_deposit") return { value: { funded_amount: opts.locks ?? opts.unallocated ?? "0", discount_amount: "0" }, cpuInstructions: 1 };
    if (method === "get_recovery") return { value: opts.recovery ?? null, cpuInstructions: 1 };
    if (method === "get_signer") {
      return {
        value: { credential_id: "0102", public_key: "04" + "ab".repeat(64), rp_id_hash: signer.rp_id_hash ?? null, guardian: signer.guardian === "GUARDIAN" ? guardian.publicKey() : signer.guardian === "SPONSOR" ? sponsor.publicKey() : signer.guardian, auth_count: 0, rotation_count: 0, created_ledger: 5, recovery_delay_secs: signer.guardian ? 172_800 : 0, require_verification: false },
        cpuInstructions: 1,
      };
    }
    return { value: null, cpuInstructions: 1 };
  };
  return { svc, sponsor, channel, arbiter, guardian, relayed, reads, s };
}

describe("LiveService 3-key role separation", () => {
  it("reports three distinct keys: fee sponsor, escrow arbiter and recovery guardian", () => {
    const h = harness({ guardian: null });
    const hl = h.svc.health();
    expect(hl.roleSeparation).toBe(true);
    expect(hl.roles).toEqual({
      roleSeparation: true,
      feeSponsor: h.sponsor.publicKey(),
      escrowArbiter: h.arbiter.publicKey(),
      recoveryGuardian: h.guardian.publicKey(),
      relayerChannel: h.channel.publicKey(),
    });
    expect(hl.sponsorPublicKey).toBe(h.sponsor.publicKey());
    expect(hl.arbiterPublicKey).toBe(h.arbiter.publicKey());
    expect(hl.guardianPublicKey).toBe(h.guardian.publicKey());
  });

  it("flags a collapsed setup where one key plays every role", () => {
    const one = Keypair.random().secret();
    const svc = new LiveService({ deployment, sponsorSecret: one, arbiterSecret: one, guardianSecret: one, log: () => undefined });
    expect(svc.health().roleSeparation).toBe(false);
  });

  it("the sponsor is neither guardian nor arbiter: a sponsor-guarded account is GuardianNotManaged and a sponsor-keyed code is rejected", async () => {
    const h = harness({ guardian: "SPONSOR" });
    const base = { accountId: ACCOUNT, newCredentialId: "a1", newPublicKey: "04" + "cd".repeat(64) };
    expect(await codeOf(h.svc.recoverPasskey({ ...base, recoveryCode: recoveryCodeFor(h.sponsor.rawSecretKey(), ACCOUNT) }))).toBe("GuardianNotManaged");
    const g = harness({ guardian: "GUARDIAN" });
    expect(await codeOf(g.svc.recoverPasskey({ ...base, recoveryCode: recoveryCodeFor(g.sponsor.rawSecretKey(), ACCOUNT) }))).toBe("InvalidRecoveryCode");
    const asSponsor = harness({ guardian: null }, { arbiter: Keypair.random().publicKey() });
    asSponsor.s.readInvoice = async () => ({ id: "1010", payer: Keypair.random().publicKey(), status: "Draft" });
    expect(await codeOf(asSponsor.svc.reconcile(1010, {}))).toBe("ArbiterNotManaged");
    expect([...h.relayed, ...g.relayed, ...asSponsor.relayed]).toHaveLength(0);
  });
});

describe("LiveService CAP-71 guardian recovery", () => {
  const newPk = "04" + "cd".repeat(64);

  it("deploys with the API recovery guardian (not the sponsor) and returns a recovery code that lets it propose a new key", async () => {
    const h = harness({ guardian: "GUARDIAN" });
    const dep = await h.svc.deployPasskey({ credentialIdHex: "0102", publicKeyHex65: "04" + "ab".repeat(64), fundTestXlm: false, enableGuardian: true });
    expect(dep).toMatchObject({ accountAddress: ACCOUNT, guardian: h.guardian.publicKey(), guardianIsApiGuardian: true });
    expect(dep.guardian).not.toBe(h.sponsor.publicKey());
    expect(dep.recoveryCode).toMatch(/^[0-9a-f]{32}$/);
    expect(h.relayed[0]?.method).toBe("deploy_passkey_account");

    const r = await h.svc.recoverPasskey({ accountId: ACCOUNT, newCredentialId: "A1B2", newPublicKey: newPk, recoveryCode: dep.recoveryCode! });
    expect(r).toMatchObject({ accountId: ACCOUNT, newCredentialId: "a1b2", oldCredentialId: "0102", guardian: h.guardian.publicKey(), readyAt: 1_800_000_000, waitSecs: 172_800 });
    const call = h.relayed.at(-1)!;
    expect(call.contractId).toBe(ACCOUNT);
    expect(call.method).toBe("propose_recovery");
    // Authorized by the guardian through CAP-71 delegation, not by a passkey.
    const auth = call.signers[ACCOUNT] as { kind: string; delegates: Keypair[] };
    expect(auth.kind).toBe("delegates");
    expect(auth.delegates.map((d) => d.publicKey())).toEqual([h.guardian.publicKey()]);
  });

  it("lets anyone finish a recovery whose time has come, and says when it has not", async () => {
    const recovery = { credential_id: "a1b2", public_key: newPk, ready_at: "1800000000" };
    const h = harness({ guardian: "GUARDIAN" }, { recovery });
    expect(await h.svc.getPasskey(ACCOUNT)).toMatchObject({ recoveryDelaySecs: 172_800, recovery: { credentialIdHex: "a1b2", readyAt: 1_800_000_000 } });
    expect(await h.svc.finishRecovery(ACCOUNT)).toMatchObject({ newCredentialId: "a1b2", rotationCount: 1 });
    expect(h.relayed.at(-1)).toMatchObject({ method: "finish_recovery", signers: {} });
    h.s.relay = async () => Promise.reject(new PaidmarkContractError("HostError: Error(Contract, #48)"));
    const early = await h.svc.finishRecovery(ACCOUNT).catch((e: HttpError) => e);
    expect(early).toMatchObject({ status: 409, code: "RecoveryNotReady", message: expect.stringContaining("2027-01-15") });
    expect(await codeOf(harness({ guardian: "GUARDIAN" }).svc.finishRecovery(ACCOUNT))).toBe("RecoveryNotReady");
  });

  it("sends the invoice's test money while the account is still being deployed, and falls back to XLM", async () => {
    const req = { credentialIdHex: "0102", publicKeyHex65: "04" + "ab".repeat(64), fundTestXlm: true, payInvoiceId: 1040 };
    const draft = { id: "1040", status: "Draft", payer: null, invoice_currency: "EURC", invoice_amount_e7: "20000000", pay_symbol: "USDC" };
    const open = (inv: Record<string, unknown>) => {
      const h = harness({ guardian: null });
      const sent: unknown[][] = [];
      let moneySent!: () => void;
      const money = new Promise<void>((r) => (moneySent = r));
      const relay = h.s.relay as (...a: unknown[]) => Promise<unknown>;
      // The deployment confirms only after the money left: a serial flow would never finish.
      h.s.relay = async (...a: unknown[]) => (await money, relay(...a));
      h.s.readInvoice = async () => inv;
      h.s.liveQuote = async () => ({ pay_amount_stroops: "20000000" });
      h.s.ensureSettlementFunds = async (to: string, _i: unknown, amount: bigint) => (sent.push(["USDC", to, amount]), moneySent(), "aa");
      h.s.topUp = async (to: string) => (sent.push(["XLM", to]), moneySent(), "bb");
      return { svc: h.svc, sent };
    };
    const first = open(draft);
    expect(await first.svc.deployPasskey(req)).toMatchObject({ accountAddress: ACCOUNT, fundingTxHash: "aa", fundedXlm: null });
    expect(first.sent).toEqual([["USDC", ACCOUNT, 20_400_000n]]);
    for (const other of [{ ...draft, status: "Funded" }, { ...draft, payer: ACCOUNT }, { ...draft, invoice_amount_e7: "500000001" }]) {
      const h = open(other);
      expect((await h.svc.deployPasskey(req)).fundingTxHash).toBe("bb");
      expect(h.sent).toEqual([["XLM", ACCOUNT]]);
    }
  });

  it("deploys without a guardian unless asked, and never hands out a recovery code then", async () => {
    const h = harness({ guardian: null });
    const dep = await h.svc.deployPasskey({ credentialIdHex: "0102", publicKeyHex65: "04" + "ab".repeat(64), fundTestXlm: false });
    expect(dep).toMatchObject({ guardian: null, guardianIsApiGuardian: false, recoveryCode: null });
  });

  it("never returns a recovery code for an account that already existed", async () => {
    const h = harness({ guardian: "GUARDIAN" });
    const read = (h.svc.chain as unknown as Record<string, (id: string, m: string) => Promise<unknown>>).read!;
    (h.svc.chain as unknown as Record<string, unknown>).read = async (id: string, m: string) => (m === "get_account" ? { value: ACCOUNT, cpuInstructions: 1 } : read(id, m));
    const dep = await h.svc.deployPasskey({ credentialIdHex: "0102", publicKeyHex65: "04" + "ab".repeat(64), fundTestXlm: false, enableGuardian: true });
    expect(dep).toMatchObject({ alreadyExisted: true, guardianIsApiGuardian: true, recoveryCode: null });
    expect(h.relayed).toHaveLength(0);
  });

  it("looks accounts up by the key and every rule, matching the factory salt", async () => {
    const h = harness({ guardian: "GUARDIAN" });
    await h.svc.deployPasskey({ credentialIdHex: "0102", publicKeyHex65: "04" + "ab".repeat(64), fundTestXlm: false, enableGuardian: true, rpId: "localhost" });
    const lookup = h.reads.find((r) => r.method === "get_account")!;
    expect(lookup.args).toHaveLength(3);
    const rules = scValToNative(lookup.args[2]!) as { guardian: string; recovery_delay_secs: bigint; require_verification: boolean; rp_id_hash: Uint8Array };
    expect([rules.guardian, Number(rules.recovery_delay_secs), rules.require_verification]).toEqual([h.guardian.publicKey(), 172_800, false]);
    // sha256("localhost")
    expect(Buffer.from(rules.rp_id_hash).toString("hex")).toBe("49960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d9763");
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

  it("refuses a recovery with a wrong code, without a guardian, with a foreign guardian or a different RP ID", async () => {
    const ok = harness({ guardian: "GUARDIAN", rp_id_hash: "49960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d9763" });
    const base = { accountId: ACCOUNT, newCredentialId: "a1", newPublicKey: newPk };
    expect(await codeOf(ok.svc.recoverPasskey({ ...base, recoveryCode: "0".repeat(32) }))).toBe("InvalidRecoveryCode");
    const code = recoveryCodeFor(ok.guardian.rawSecretKey(), ACCOUNT);
    expect(await codeOf(ok.svc.recoverPasskey({ ...base, recoveryCode: code, newRpId: "paidmark-login.evil" }))).toBe("RpIdMismatch");
    expect(await codeOf(ok.svc.recoverPasskey({ ...base, newPublicKey: "04" + "ab".repeat(64), recoveryCode: code }))).toBe("SameKey");
    expect(ok.relayed).toHaveLength(0);
    // sha256("localhost") is the pinned hash above, so the same RP ID passes.
    expect(await codeOf(ok.svc.recoverPasskey({ ...base, recoveryCode: code, newRpId: "localhost" }))).toBe("resolved");

    const none = harness({ guardian: null });
    expect(await codeOf(none.svc.recoverPasskey({ ...base, recoveryCode: code }))).toBe("NoGuardian");
    const foreign = harness({ guardian: Keypair.random().publicKey() });
    expect(await codeOf(foreign.svc.recoverPasskey({ ...base, recoveryCode: recoveryCodeFor(foreign.guardian.rawSecretKey(), ACCOUNT) }))).toBe("GuardianNotManaged");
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
    getHealth: async () => ({ oldestLedger: 1, latestLedger: 500 }),
    getEvents: async () => ({
      events: txHashes.map((txHash) => ({
        topic: [scv.symbol("transfer"), scv.address(from), scv.address(ESCROW), scv.string("native")],
        value: scv.struct({ amount: scv.i128(1000n), to_muxed_id: scv.u64(muxedId) }),
        txHash,
        ledger: 120,
      })),
      cursor: String(500n << 32n),
      latestLedger: 500,
    }),
  });

  it("refuses a payer whose transfer to W... it cannot find (403 PayerNotVerified), bound or not", async () => {
    const h = harness({ guardian: null });
    h.s.liveQuote = async () => ({ pay_amount_stroops: "1000" });
    (h.svc.chain as unknown as Record<string, unknown>).server = transferEvents(Keypair.random().publicKey(), []);
    const mallory = Keypair.random().publicKey();
    h.s.readInvoice = async () => invoice({ creator: h.channel.publicKey() });
    expect(await codeOf(h.svc.reconcile(1010, { payer: mallory }))).toBe("PayerNotVerified");
    h.s.readInvoice = async () => invoice({ creator: mallory, payer: mallory });
    expect(await codeOf(h.svc.reconcile(1010, {}))).toBe("PayerNotVerified");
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
    expect(await codeOf(h.svc.reconcile(1010, {}))).toBe("PayerNotVerified");
    expect(h.relayed).toHaveLength(0);
  });

  it("signs as the escrow arbiter key (not the sponsor) with the verified transfer's hash as tx_ref, for any creator", async () => {
    const h = harness({ guardian: null });
    const payer = Keypair.random().publicKey();
    h.s.readInvoice = async () => invoice({ creator: Keypair.random().publicKey() });
    h.s.liveQuote = async () => ({ pay_amount_stroops: "1000" });
    (h.svc.chain as unknown as Record<string, unknown>).server = transferEvents(payer, ["cd".repeat(32)]);
    const r = await h.svc.reconcile(1010, { payer });
    expect(r.payer).toBe(payer);
    expect(r.txRef).toBe("cd".repeat(32));
    const call = h.relayed.at(-1)!;
    expect(call.method).toBe("reconcile_direct_muxed_deposit");
    expect(Object.keys(call.signers)).toEqual([h.arbiter.publicKey()]);
    const sim = h.reads.find((x) => x.method === "reconcile_direct_muxed_deposit")!;
    expect(sim.args).toHaveLength(4);
    expect(scValToNative(sim.args[2]!)).toBe("XLM");
    expect(Buffer.from(scValToNative(sim.args[3]!) as Uint8Array).toString("hex")).toBe("cd".repeat(32));
  });

  it("skips already reconciled transfers and answers 409 TxAlreadyReconciled when none is left", async () => {
    const payer = Keypair.random().publicKey();
    const used = "aa".repeat(32);
    const fresh = "bb".repeat(32);
    const h = harness({ guardian: null }, { reconciled: [used] });
    h.s.readInvoice = async () => invoice({ payer });
    h.s.liveQuote = async () => ({ pay_amount_stroops: "1000" });
    (h.svc.chain as unknown as Record<string, unknown>).server = transferEvents(payer, [used, fresh]);
    expect((await h.svc.reconcile(1010, {})).txRef).toBe(fresh);
    const all = harness({ guardian: null }, { reconciled: [used] });
    all.s.readInvoice = async () => invoice({ payer });
    all.s.liveQuote = async () => ({ pay_amount_stroops: "1000" });
    (all.svc.chain as unknown as Record<string, unknown>).server = transferEvents(payer, [used]);
    expect(await codeOf(all.svc.reconcile(1010, {}))).toBe("TxAlreadyReconciled");
    expect(all.relayed).toHaveLength(0);
  });

  it("refuses with ArbiterNotManaged when the escrow arbiter is not this API's arbiter key", async () => {
    const h = harness({ guardian: null }, { arbiter: Keypair.random().publicKey() });
    h.s.readInvoice = async () => invoice({ payer: Keypair.random().publicKey() });
    expect(await codeOf(h.svc.reconcile(1010, {}))).toBe("ArbiterNotManaged");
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

describe("every prepared action has a way to be sent", () => {
  it("the old key stops a running recovery through the server", async () => {
    const h = harness({ guardian: "GUARDIAN" });
    const chain = h.svc.chain as unknown as Record<string, unknown>;
    chain.prepareInvoke = async (_: unknown, signer: string) => ({ payload: new Uint8Array(32), validUntil: 9, preimageXdr: "", signer });
    const sent: string[] = [];
    h.s.beside = async (lane: string) => {
      sent.push(lane);
      return { hash: "cd".repeat(32), ledger: 2, returnValue: null, cpuInstructions: 1, checkAuthCpuInstructions: 1, feeBumped: true, feeSource: "", feeChargedStroops: 1, explorerUrl: "x" };
    };
    const { requestId } = await h.svc.prepareCancelRecovery(ACCOUNT);
    const sig = { signatureHex64: "00".repeat(64), authenticatorDataHex: "00".repeat(37), clientDataJsonBase64: "e30" };
    const r = await h.svc.submitPrepared(requestId, sig);
    expect(r).toMatchObject({ action: "cancel-recovery", signedBy: "passkey", txHash: "cd".repeat(32) });
    expect(sent).toEqual([ACCOUNT]);
  });
});

describe("LiveService refund_unallocated_deposit (unallocated deposits)", () => {
  const payer = Keypair.random().publicKey();
  const t1 = "a1".repeat(32);
  const t2 = "b2".repeat(32);
  const events = (rows: [string, bigint, number][]) => ({
    getHealth: async () => ({ oldestLedger: 1, latestLedger: 500 }),
    getEvents: async () => ({
      events: rows.map(([txHash, amount, ledger]) => ({
        topic: [scv.symbol("transfer"), scv.address(payer), scv.address(ESCROW), scv.string("native")],
        value: scv.struct({ amount: scv.i128(amount), to_muxed_id: scv.u64(1010n) }),
        txHash,
        ledger,
      })),
      cursor: String(500n << 32n),
      latestLedger: 500,
    }),
  });
  const draft = (over: Record<string, unknown> = {}) => ({
    id: "1010",
    creator: "",
    payer,
    status: "Draft",
    pay_symbol: "XLM",
    pay_token: ACCOUNT,
    created_ledger: 100,
    funded_amount: "0",
    discount_amount: "0",
    expiry_ts: "1",
    ...over,
  });

  it("groups transfers per transaction and owes sent - allocated - refunded", () => {
    const ev = (txHash: string, amount: bigint, ledger: number): ContractEventLike => ({
      topic: [scv.symbol("transfer"), scv.address(payer), scv.address(ESCROW), scv.string("native")],
      value: scv.struct({ amount: scv.i128(amount), to_muxed_id: scv.u64(1010n) }),
      txHash,
      ledger,
    });
    const rows = groupInvoiceTransfers([ev(t2, 30n, 12), ev(t1, 50n, 10), ev(t1, 20n, 10)], { from: payer, escrow: ESCROW, invoiceId: 1010 });
    expect(rows).toEqual([
      { txHash: t1, ledger: 10, amountStroops: 70n },
      { txHash: t2, ledger: 12, amountStroops: 30n },
    ]);
    expect(owedToPayer({ transfers: rows, allocatedStroops: 60n, refundedTxHashes: new Set() }).owedStroops).toBe(40n);
    expect(owedToPayer({ transfers: rows, allocatedStroops: 60n, refundedTxHashes: new Set([t2]) }).owedStroops).toBe(10n);
    expect(owedToPayer({ transfers: rows, allocatedStroops: 100n, refundedTxHashes: new Set() }).owedStroops).toBe(0n);
    expect(excessRefFor(t1)).toMatch(/^[0-9a-f]{64}$/);
    expect(excessRefFor(t1)).not.toBe(t1);
  });

  it("refunds an expired Draft's stranded transfer in full, signed by the arbiter, with its tx hash as tx_ref", async () => {
    const h = harness({ guardian: null }, { unallocated: "5000" });
    h.s.readInvoice = async () => draft();
    (h.svc.chain as unknown as Record<string, unknown>).server = events([[t1, 700n, 120]]);
    const r = await h.svc.refundUnallocated(1010, { payer });
    expect(r).toMatchObject({ refundedStroops: "700", txRef: t1, refKind: "transfer", sentStroops: "700", allocatedStroops: "0", owedStroops: "700" });
    const call = h.relayed.at(-1)!;
    expect(call.method).toBe("refund_unallocated_deposit");
    expect(Object.keys(call.signers)).toEqual([h.arbiter.publicKey()]);
  });

  it("refunds only the excess of a reconciled overpayment, under its derived single-use reference", async () => {
    const h = harness({ guardian: null }, { unallocated: "250", reconciled: [t1] });
    h.s.readInvoice = async () => draft({ status: "Funded", funded_amount: "1000" });
    (h.svc.chain as unknown as Record<string, unknown>).server = events([[t1, 1250n, 120]]);
    const r = await h.svc.refundUnallocated(1010, { payer });
    expect(r).toMatchObject({ refundedStroops: "250", txRef: excessRefFor(t1), refKind: "excess", refTransferTx: t1 });
  });

  it("counts an early payment discount as returned already", async () => {
    const h = harness({ guardian: null }, { unallocated: "999", reconciled: [t1] });
    h.s.readInvoice = async () => draft({ status: "Funded", funded_amount: "980", discount_amount: "20" });
    (h.svc.chain as unknown as Record<string, unknown>).server = events([[t1, 1000n, 120]]);
    expect(await codeOf(h.svc.refundUnallocated(1010, { payer }))).toBe("NothingToRefund");
  });

  it("never refunds more than the unallocated balance, nor anything once the payer is made whole", async () => {
    const capped = harness({ guardian: null }, { unallocated: "300" });
    capped.s.readInvoice = async () => draft();
    (capped.svc.chain as unknown as Record<string, unknown>).server = events([[t1, 700n, 120]]);
    expect((await capped.svc.refundUnallocated(1010, { payer })).refundedStroops).toBe("300");

    const whole = harness({ guardian: null }, { unallocated: "999", refunded: [t1] });
    whole.s.readInvoice = async () => draft();
    (whole.svc.chain as unknown as Record<string, unknown>).server = events([[t1, 700n, 120]]);
    expect(await codeOf(whole.svc.refundUnallocated(1010, { payer }))).toBe("NothingToRefund");

    const funded = harness({ guardian: null }, { unallocated: "999" });
    funded.s.readInvoice = async () => draft({ status: "Funded", funded_amount: "700", funding_method: "MuxedDeposit" });
    (funded.svc.chain as unknown as Record<string, unknown>).server = events([[t1, 700n, 120]]);
    expect(await codeOf(funded.svc.refundUnallocated(1010, { payer }))).toBe("NothingToRefund");

    const empty = harness({ guardian: null }, { unallocated: "0" });
    empty.s.readInvoice = async () => draft();
    (empty.svc.chain as unknown as Record<string, unknown>).server = events([[t1, 700n, 120]]);
    expect(await codeOf(empty.svc.refundUnallocated(1010, { payer }))).toBe("NothingToRefund");
    expect([...whole.relayed, ...funded.relayed, ...empty.relayed]).toHaveLength(0);
  });

  it("refuses while the deposit can still fund an open Draft, and refunds it once reconcile fails", async () => {
    const open = harness({ guardian: null }, { unallocated: "700" });
    open.s.readInvoice = async () => draft({ expiry_ts: String(Math.floor(Date.now() / 1000) + 86_400) });
    (open.svc.chain as unknown as Record<string, unknown>).server = events([[t1, 700n, 120]]);
    expect(await codeOf(open.svc.refundUnallocated(1010, { payer }))).toBe("ReconcilableDeposit");
    expect(open.relayed).toHaveLength(0);

    const moved = harness({ guardian: null }, { unallocated: "700", reconcileOk: false });
    moved.s.readInvoice = async () => draft({ expiry_ts: String(Math.floor(Date.now() / 1000) + 86_400) });
    (moved.svc.chain as unknown as Record<string, unknown>).server = events([[t1, 700n, 120]]);
    expect((await moved.svc.refundUnallocated(1010, { payer })).refundedStroops).toBe("700");
  });

  it("never counts a transfer that went back already towards a new payment", async () => {
    const open = { expiry_ts: String(Math.floor(Date.now() / 1000) + 86_400) };
    // 600 came and went back, 600 came again: the price of 1000 is not here, even when others left money in the contract.
    const back = harness({ guardian: null }, { unallocated: "5000", locks: "1000", refunded: [t1] });
    back.s.readInvoice = async () => draft(open);
    back.s.liveQuote = async () => ({ pay_amount_stroops: "1000" });
    (back.svc.chain as unknown as Record<string, unknown>).server = events([[t1, 600n, 120], [t2, 600n, 130]]);
    expect(await codeOf(back.svc.reconcile(1010, { payer }))).toBe("PayerNotVerified");
    expect(back.relayed).toHaveLength(0);

    const paid = harness({ guardian: null }, { unallocated: "1000", refunded: [t1] });
    paid.s.readInvoice = async () => draft(open);
    paid.s.liveQuote = async () => ({ pay_amount_stroops: "1000" });
    (paid.svc.chain as unknown as Record<string, unknown>).server = events([[t1, 600n, 120], [t2, 1000n, 130]]);
    await codeOf(paid.svc.reconcile(1010, { payer }));
    expect(paid.relayed.map((x) => x.method)).toEqual(["reconcile_direct_muxed_deposit"]);
  });

  it("takes a deposit that the rate left a little short, but never with money of others", async () => {
    const open = { expiry_ts: String(Math.floor(Date.now() / 1000) + 86_400) };
    const run = async (locks: string) => {
      const h = harness({ guardian: null }, { unallocated: "5000", locks });
      h.s.readInvoice = async () => draft(open);
      h.s.liveQuote = async () => ({ pay_amount_stroops: "1000" });
      (h.svc.chain as unknown as Record<string, unknown>).server = events([[t1, 995n, 120]]);
      return [await codeOf(h.svc.reconcile(1010, { payer })), await codeOf(h.svc.refundUnallocated(1010, { payer }))];
    };
    // Either way one of the two calls moves the money, so a deposit is never stuck between them.
    expect(await run("995")).toEqual(["resolved", "ReconcilableDeposit"]);
    expect(await run("1000")).toEqual(["PayerNotVerified", "resolved"]);
  });

  it("refuses an unverified sender and a foreign arbiter", async () => {
    const h = harness({ guardian: null }, { unallocated: "700" });
    h.s.readInvoice = async () => draft();
    (h.svc.chain as unknown as Record<string, unknown>).server = events([]);
    expect(await codeOf(h.svc.refundUnallocated(1010, { payer }))).toBe("PayerNotVerified");
    const foreign = harness({ guardian: null }, { arbiter: Keypair.random().publicKey() });
    foreign.s.readInvoice = async () => draft();
    expect(await codeOf(foreign.svc.refundUnallocated(1010, { payer }))).toBe("ArbiterNotManaged");
    expect([...h.relayed, ...foreign.relayed]).toHaveLength(0);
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

  it("deliver and dispute need a signer in the right role and an open milestone", async () => {
    const h = harness({ guardian: null });
    // The harness knows one passkey account; any other contract cannot answer a signature request.
    h.s.readInvoice = async () => funded([{ recipient: ESCROW, bps: 10_000 }]);
    h.s.isPasskeyAccount = async (a: string) => a === ACCOUNT;
    expect(await codeOf(h.svc.milestonePrepare(1011, 1, "deliver"))).toBe("MissingDeliveryHash");
    expect(await codeOf(h.svc.milestonePrepare(1011, 1, "deliver", { fileHash: "ab".repeat(32) }))).toBe("Unauthorized");
    expect(await codeOf(h.svc.milestonePrepare(1011, 0, "deliver", { fileHash: "ab".repeat(32) }))).toBe("MilestoneAlreadyReleased");
    expect(await codeOf(h.svc.milestonePrepare(1011, 4, "dispute"))).toBe("InvalidMilestoneIndex");
    h.s.readInvoice = async () => ({ ...funded([]), status: "Draft" });
    expect(await codeOf(h.svc.milestonePrepare(1011, 1, "dispute"))).toBe("InvalidInvoiceState");
  });

  it("an invoice with its own arbiter is decided by that arbiter's signature and by nobody else", async () => {
    const h = harness({ guardian: null });
    h.s.isPasskeyAccount = async (a: string) => a === ACCOUNT;
    const inv = funded([{ recipient: h.svc.studioAccounts().contractor, bps: 10_000 }], ESCROW);
    h.s.readInvoice = async () => inv;
    expect(await codeOf(h.svc.milestonePrepare(1011, 1, "resolve", { payStudio: true }))).toBe("NoArbiter");
    expect(await codeOf(h.svc.studioArbitrate(1011, 1, true))).toBe("ArbiterNotManaged");
    h.s.readInvoice = async () => ({ ...inv, arbiter: ACCOUNT });
    expect(await codeOf(h.svc.studioArbitrate(1011, 1, true))).toBe("ArbiterNotManaged");
    let prepared: unknown;
    (h.svc.chain as unknown as Record<string, unknown>).prepareInvoke = async (o: { method: string; args: xdr.ScVal[] }, signer: string) => {
      prepared = { method: o.method, signer, args: o.args.map(scValToNative) };
      return { payload: new Uint8Array(32), validUntil: 9 };
    };
    (h.svc.chain as unknown as Record<string, unknown>).completeInvoke = async () => ({ hash: "cd".repeat(32), ledger: 1, returnValue: null });
    const { requestId } = await h.svc.milestonePrepare(1011, 1, "resolve", { payStudio: false });
    const assertion = { authenticatorDataHex: "00".repeat(37), clientDataJsonBase64: "e30=", signatureHex64: "11".repeat(64) } as never;
    expect(await h.svc.submitPrepared(requestId, assertion)).toMatchObject({ action: "resolve", signedBy: "passkey" });
    expect(prepared).toEqual({ method: "resolve_dispute", signer: ACCOUNT, args: [1011n, 1, false] });
    expect(h.relayed).toHaveLength(0);
  });

  it("lets either side offer a split with its own signature, and take it back", async () => {
    const h = harness({ guardian: null });
    h.s.isPasskeyAccount = async (a: string) => a === ACCOUNT || a === ESCROW;
    h.s.readInvoice = async () => funded([{ recipient: ACCOUNT, bps: 10_000 }], ESCROW);
    const prepared: unknown[] = [];
    (h.svc.chain as unknown as Record<string, unknown>).prepareInvoke = async (o: { method: string; args: xdr.ScVal[] }, signer: string) => {
      prepared.push([o.method, signer, ...o.args.slice(2).map((a) => scValToNative(a) as unknown)]);
      return { payload: new Uint8Array(32), validUntil: 9 };
    };
    await h.svc.milestonePrepare(1011, 1, "offer", { side: "client", studioBps: 6_000 });
    await h.svc.milestonePrepare(1011, 1, "offer", { side: "studio", studioBps: null });
    expect(prepared).toEqual([
      ["offer_split", ESCROW, ESCROW, 6_000],
      ["offer_split", ACCOUNT, ACCOUNT, null],
    ]);
    expect(await codeOf(h.svc.milestonePrepare(1011, 1, "offer", { side: "client" }))).toBe("MissingOffer");
    await h.svc.milestonePrepare(1011, 1, "seal", { side: "client", seal: "ab".repeat(32) });
    await h.svc.milestonePrepare(1011, 1, "seal", { side: "studio", seal: null });
    expect(prepared.slice(2).map((p) => (p as unknown[]).map((v) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v)))).toEqual([
      ["seal_offer", ESCROW, ESCROW, "ab".repeat(32)],
      ["seal_offer", ACCOUNT, ACCOUNT, null],
    ]);
  });

  it("the demo studio takes half or more of a milestone, asks for half otherwise, and never answers twice", async () => {
    const h = harness({ guardian: null });
    const review = { milestone_index: 1, released: false, delivered_at: "5", payer_offer: 3_000 as number | null, contractor_offer: null as number | null };
    const asked: unknown[] = [];
    h.s.readInvoice = async () => funded([{ recipient: h.svc.studioAccounts().contractor, bps: 10_000 }]);
    Object.assign(h.svc.chain as unknown as Record<string, unknown>, {
      read: async () => ({ value: [{ ...review, milestone_index: 0, released: true }, review] }),
      invoke: async (o: { args: xdr.ScVal[] }) => {
        const bps = scValToNative(o.args[3]!) as number;
        asked.push(bps);
        review.contractor_offer = bps;
        return { hash: "cd".repeat(32), ledger: 1, returnValue: bps === review.payer_offer ? { payout_amount: "1" } : null };
      },
    });
    expect(await h.svc.studioAnswerOffer(1011, 1)).toMatchObject({ studioBps: 5_000, settled: false });
    expect(await h.svc.studioAnswerOffer(1011, 1)).toBeNull();
    review.payer_offer = 6_000;
    expect(await h.svc.studioAnswerOffer(1011, 1)).toMatchObject({ studioBps: 6_000, settled: true });
    review.payer_offer = null;
    expect(await h.svc.studioAnswerOffer(1011, 1)).toBeNull();
    expect(asked).toEqual([5_000, 6_000]);
  });

  it("opens two sealed offers together, and the demo studio answers with a seal of one half", async () => {
    const h = harness({ guardian: null });
    const review = { milestone_index: 1, released: false, delivered_at: "5", awarded_at: "0", payer_sealed: null as string | null, contractor_sealed: null as string | null };
    const opened: unknown[] = [];
    let refuse: Error | null = null;
    const store = new MemoryStore();
    h.svc.offers = new OfferDesk(store, Buffer.from("secret"));
    h.s.readInvoice = async () => funded([{ recipient: h.svc.studioAccounts().contractor, bps: 10_000 }]);
    Object.assign(h.svc.chain as unknown as Record<string, unknown>, {
      read: async (_c: string, method: string) => {
        if (method === "open_offers" && refuse) throw refuse;
        return { value: [{ ...review, milestone_index: 0, released: true }, review] };
      },
      invoke: async (o: { method: string; args: xdr.ScVal[] }) => {
        expect(o.method).toBe("seal_offer");
        review.contractor_sealed = Buffer.from(scValToNative(o.args[3]!) as Uint8Array).toString("hex");
        return { hash: "cd".repeat(32), ledger: 1, returnValue: null };
      },
    });
    h.s.relay = async (_c: string, method: string, args: xdr.ScVal[]) => {
      const [, , client, , studio] = args.map((a) => scValToNative(a) as unknown);
      opened.push([method, client, studio]);
      return { hash: "cd".repeat(32), ledger: 1, returnValue: null };
    };
    const seal = async (bps: number, salt: string) => (review.payer_sealed = await offerSeal({ invoice: 1011, milestone: 1, side: "client", studioBps: bps, saltHex: salt }));
    const [one, two] = ["07".repeat(32), "08".repeat(32)];

    await seal(3_000, one);
    // A number that does not fit the seal on the ledger is not taken.
    expect(await codeOf(h.svc.openOffer(1011, 1, "client", 6_000, one))).toBe("SealedOfferMismatch");
    // Before the other side has sealed one, this server does not want to know the number.
    expect(await codeOf(h.svc.openOffer(1011, 1, "client", 3_000, one))).toBe("OtherOfferNotSealed");
    expect(await store.list("")).toEqual([]);
    review.contractor_sealed = "ee".repeat(32);
    // With both seals there it waits for the second number, and the store does not show the first.
    expect(await h.svc.openOffer(1011, 1, "client", 3_000, one)).toEqual({ opened: null });
    expect(JSON.stringify(await store.list(""))).not.toMatch(/3000|0707/);
    expect(await h.svc.studioAnswerSeal(1011, 1)).toMatchObject({ settled: false });
    const first = review.contractor_sealed;

    await seal(6_500, two);
    refuse = new PaidmarkContractError("HostError: Error(Contract, #42)");
    await h.svc.openOffer(1011, 1, "client", 6_500, two);
    await expect(h.svc.studioAnswerSeal(1011, 1)).rejects.toMatchObject({ status: 422 });
    expect(review.contractor_sealed).not.toBe(first);
    refuse = null;
    expect(await h.svc.studioAnswerSeal(1011, 1)).toMatchObject({ settled: true });
    expect(opened).toEqual([["open_offers", 3_000, 5_000], ["open_offers", 6_500, 5_000]]);
    review.payer_sealed = null;
    expect(await h.svc.studioAnswerSeal(1011, 1)).toBeNull();
  });

  it("prepares mark_milestone_delivered for the lead contractor passkey account", async () => {
    const h = harness({ guardian: null });
    h.s.readInvoice = async () => funded([{ recipient: ACCOUNT, bps: 10_000 }]);
    let prepared: { method?: string; signer?: string; hash?: string } = {};
    (h.svc.chain as unknown as Record<string, unknown>).prepareInvoke = async (o: { method: string; args: xdr.ScVal[] }, signer: string) => {
      prepared = { method: o.method, signer, hash: Buffer.from(scValToNative(o.args[2]!)).toString("hex") };
      return { payload: new Uint8Array(32), validUntil: 9 };
    };
    const r = await h.svc.milestonePrepare(1011, 1, "deliver", { fileHash: "ab".repeat(32) });
    expect(prepared).toEqual({ method: "mark_milestone_delivered", signer: ACCOUNT, hash: "ab".repeat(32) });
    expect(r).toMatchObject({ signer: ACCOUNT, action: "mark_milestone_delivered(1011)" });
  });

  it("the demo studio delivers the next open milestone once, with its own key, and only on its own invoices", async () => {
    const h = harness({ guardian: null });
    const own = [{ recipient: h.svc.studioAccounts().contractor, bps: 10_000 }];
    const review = (delivered_at: string) => ({ value: [{ milestone_index: 0, released: true, delivered_at: "0" }, { milestone_index: 1, released: false, delivered_at }] });
    const sent: { method: string; source: string; args: unknown[] }[] = [];
    let delivered = "0";
    h.s.readInvoice = async () => funded(own);
    Object.assign(h.svc.chain as unknown as Record<string, unknown>, {
      read: async () => review(delivered),
      invoke: async (o: { method: string; source: Keypair; args: xdr.ScVal[] }) => {
        sent.push({ method: o.method, source: o.source.publicKey(), args: o.args.slice(0, 2).map(scValToNative) });
        delivered = "1000";
        return { hash: "cd".repeat(32), ledger: 1 };
      },
    });
    const [first, second] = await Promise.all([h.svc.studioDeliver(1011, () => "ab".repeat(32)), h.svc.studioDeliver(1011, () => "ab".repeat(32))]);
    expect(first).toMatchObject({ milestoneIndex: 1, txHash: "cd".repeat(32) });
    expect(second).toBeNull();
    expect(sent).toEqual([{ method: "mark_milestone_delivered", source: own[0]!.recipient, args: [1011n, 1] }]);

    h.s.readInvoice = async () => funded([{ recipient: ACCOUNT, bps: 10_000 }]);
    expect(await codeOf(h.svc.studioDeliver(1011, () => "ab".repeat(32)))).toBe("NotDemoStudio");
    expect(await codeOf(h.svc.studioArbitrate(1011, 1, true))).toBe("NotDemoStudio");
    expect(sent).toHaveLength(1);
  });

  it("the demo studio goes on to the next milestone when the client approves one before its delivery arrives", async () => {
    const h = harness({ guardian: null });
    const own = [{ recipient: h.svc.studioAccounts().contractor, bps: 10_000 }];
    let released = [false, false];
    const sent: unknown[] = [];
    h.s.readInvoice = async () => ({ ...funded(own), released: [...released] });
    Object.assign(h.svc.chain as unknown as Record<string, unknown>, {
      read: async () => ({ value: released.map((r, i) => ({ milestone_index: i, released: r, delivered_at: "0" })) }),
      invoke: async (o: { args: xdr.ScVal[] }) => {
        const index = scValToNative(o.args[1]!) as number;
        sent.push(index);
        if (index === 0) {
          released = [true, false];
          throw new PaidmarkContractError("HostError: Error(Contract, #19)");
        }
        return { hash: "cd".repeat(32), ledger: 1 };
      },
    });
    expect(await h.svc.studioDeliver(1011, () => "ab".repeat(32))).toMatchObject({ milestoneIndex: 1 });
    expect(sent).toEqual([0, 1]);

    released = [false, false];
    (h.svc.chain as unknown as Record<string, unknown>).invoke = async () => {
      released = [true, true];
      throw new PaidmarkContractError("HostError: Error(Contract, #19)");
    };
    expect(await h.svc.studioDeliver(1011, () => "ab".repeat(32))).toBeNull();

    released = [false, false];
    (h.svc.chain as unknown as Record<string, unknown>).invoke = async () => Promise.reject(new PaidmarkContractError("HostError: Error(Contract, #27)"));
    await expect(h.svc.studioDeliver(1011, () => "ab".repeat(32))).rejects.toThrow(PaidmarkContractError);
  });

  it("claim simulates first and maps a contract rejection to 422 with its error name", async () => {
    const h = harness({ guardian: null });
    h.s.readInvoice = async () => funded([{ recipient: ACCOUNT, bps: 10_000 }]);
    const { PaidmarkContractError } = await import("@paidmark/sdk");
    const read = (h.svc.chain as unknown as Record<string, (id: string, m: string, a?: unknown) => Promise<unknown>>).read!;
    (h.svc.chain as unknown as Record<string, unknown>).read = async (id: string, m: string, a?: unknown) => {
      if (m === "claim_milestone_after_review") throw new PaidmarkContractError("HostError: Error(Contract, #29)");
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