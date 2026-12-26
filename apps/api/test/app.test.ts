import type { AddressInfo } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PaidmarkContractError,
  auditRecoveryHtml,
  canonicalJson,
  canonicalReceipt,
  deriveInvoiceAddress,
  fingerprintOf,
  heartbeatFingerprint,
  renderRecoveryHtml,
  sha256Hex,
  verifyHeartbeatRun,
  type HeartbeatRun,
} from "@paidmark/sdk";
import { createInvoiceSchema, createApp } from "../src/app.js";
import { loadDotEnv } from "../src/env.js";
import { HttpError, type ApiService } from "../src/types.js";

const C = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const G = "GBS4CXNTZZC2IUN64LUMTPNZMUDAQBCA3ETK5NATSYVMV4YZYTUIXA2M";
const tx = {
  txHash: "ab".repeat(32),
  ledger: 1,
  explorerUrl: "x",
  cpuInstructions: 5,
  checkAuthCpuInstructions: 3,
  feeBumped: true,
  feeSource: G,
  feeSponsoredStroops: 100,
  userFeeStroops: 0 as const,
};
const sig = {
  signatureHex64: "11".repeat(64),
  authenticatorDataHex: "22".repeat(37),
  clientDataJsonBase64: "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0=",
};

const PREPARED = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const calls: { name: string; args: unknown[] }[] = [];
/** The cancel code the stub service accepts (the real one is an HMAC of the channel seed). */
const CANCEL_OK = "c0".repeat(16);

const receiptFixture = canonicalReceipt(
  {
    id: "1001",
    reference: "Q4 Design Retainer",
    status: "Completed",
    payer: C,
    invoice_currency: "EURC",
    invoice_amount_e7: "250000000",
    pay_token: C,
    pay_symbol: "XLM",
    locked_fx_rate_e7: "96154172",
    locked_pay_usd_e7: "267550000",
    funded_amount: "100",
    released_amount: "100",
    refunded_amount: "0",
    funded_at: "1",
    funded_ledger: 2,
    funding_method: "MuxedDeposit",
    milestones: [{ label: "All", bps: 10000 }],
    released: [true],
    splits: [{ recipient: G, bps: 10000 }],
  },
  [{ milestone_index: 0, label: "All", payout_amount: "100", payout_usd_e7: "1", locked_fx_rate_e7: "96154172", payouts: [{ recipient: G, bps: 10000, amount: "100" }], released_at: "3", released_ledger: 4 }],
  C,
);
const snapshotFixture = { version: "paidmark-stats-v2", passkeyAccounts: 9, strandedStroops: "0", invoices: { total: 15 } };
const runBody: Omit<HeartbeatRun, "fingerprint"> = {
  version: "paidmark-heartbeat-v2",
  run: 16,
  source: "api",
  network: "stellar-testnet",
  startedAt: "2026-12-22T20:00:00.000Z",
  ledger: 6390000,
  protocolVersion: 30,
  elapsedMs: 800,
  xlmSpent: "0",
  pass: true,
  passed: 6,
  total: 6,
  reflector: null,
  reflectorFingerprint: null,
  escrowStats: null,
  invoices: [],
  passkey: null,
  checks: [],
};
const rec =
  <T>(name: string, value: T | ((...a: unknown[]) => T)) =>
  async (...args: unknown[]): Promise<T> => {
    calls.push({ name, args });
    return typeof value === "function" ? (value as (...a: unknown[]) => T)(...args) : value;
  };

const stub: ApiService = {
  health: () => ({
    ok: true,
    protocolVersion: 30,
    network: "testnet",
    sponsorPublicKey: G,
    channelPublicKey: G,
    demoPayerAccount: C,
    externalWalletAccount: G,
    contracts: { fxGuard: C, accountFactory: C, escrow: C, passkeyAccountWasmHash: "00", reflectorOracle: C, nativeXlmSac: C, usdcSac: C },
  }),
  state: rec("state", { network: "testnet" } as never),
  quote: rec("quote", (cur, amt, pay) => ({ currency: cur, amount: amt, pay, pay_amount_stroops: "10" }) as never),
  getInvoice: rec("getInvoice", (id) => {
    if (id === 404) throw new HttpError(404, "invoice 404 not found", "InvoiceNotFound");
    return { invoice: { id: String(id) } } as never;
  }),
  deployPasskey: rec("deployPasskey", (input) => {
    const guardian = (input as { guardian?: string; enableGuardian?: boolean }).guardian ?? ((input as { enableGuardian?: boolean }).enableGuardian ? G : null);
    return { accountAddress: C, alreadyExisted: false, rpIdHashHex: null, guardian, guardianIsApiGuardian: guardian === G, recoveryCode: guardian === G ? "ab".repeat(16) : null, tx, txHash: tx.txHash, feeSponsoredStroops: 100, fundingTxHash: null, fundedXlm: null };
  }),
  getPasskey: rec("getPasskey", (accountId) => {
    if (accountId === "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA") throw new HttpError(404, "not a passkey account", "PasskeyAccountNotFound");
    return { accountId: accountId as string, credentialIdHex: "0102", publicKeyHex: "04" + "ab".repeat(64), rpIdHashHex: "cd".repeat(32), guardian: G, guardianIsApiGuardian: true, recoveryDelaySecs: 60, requireVerification: false, recovery: null, authCount: 2, rotationCount: 0, createdLedger: 9 };
  }),
  recoverPasskey: rec("recoverPasskey", (input) => {
    const i = input as { accountId: string; newCredentialId: string; newPublicKey: string; recoveryCode: string };
    if (i.recoveryCode === "00".repeat(16)) throw new HttpError(403, "recovery code does not match this account", "InvalidRecoveryCode");
    return { txHash: tx.txHash, accountId: i.accountId, newCredentialId: i.newCredentialId, oldCredentialId: "0102", newPublicKey: i.newPublicKey, guardian: G, readyAt: 1_800_000_000, waitSecs: 60, tx };
  }),
  finishRecovery: rec("finishRecovery", (accountId) => ({ accountId: accountId as string, newCredentialId: "a1", rotationCount: 1, txHash: tx.txHash, tx })),
  prepareCancelRecovery: rec("prepareCancelRecovery", { requestId: "r", challengeHex32: "00".repeat(32), signer: C, action: "cancel_recovery", expiresAtLedger: 1 }),
  settleDelivery: rec("settleDelivery", { txHash: tx.txHash, tx, receipt: { milestone_index: 0 } as never }),
  proveBadPiece: rec("proveBadPiece", { txHash: tx.txHash, tx, returnedStroops: "10" }),
  followAward: rec("followAward", undefined),
  verifyPasskey: rec("verifyPasskey", (input) => {
    if ((input as { challengeHex32: string }).challengeHex32 === "ee".repeat(32)) {
      throw new PaidmarkContractError("HostError: Error(Contract, #26)");
    }
    return { verified: true, cpuInstructions: 3_700_000, method: "m", contractId: C };
  }),
  createInvoice: rec("createInvoice", { invoiceId: 1006, muxedAddress: "W", txHash: tx.txHash, tx, quote: {} as never, cancelCode: CANCEL_OK }),
  fundDemo: rec("fundDemo", (id) => {
    // Shapes the Stellar RPC and Horizon clients throw as plain objects.
    if (id === 1501) throw { code: -32603, message: "rpc internal error" };
    if (id === 1502) throw { error: { message: "nested upstream failure" } };
    if (id === 1503) throw { status: 503, extras: { result_codes: { transaction: "tx_bad_seq" } } };
    if (id === 1504) throw {};
    return { txHash: tx.txHash, tx, muxedAddress: "W", fundedStroops: "1", lockedRate: "1", topUpTxHash: null };
  }),
  fundPrepare: rec("fundPrepare", { requestId: "r", challengeHex32: "00".repeat(32), signer: C, action: "a", expiresAtLedger: 1 }),
  releasePrepare: rec("releasePrepare", { requestId: "r", challengeHex32: "00".repeat(32), signer: C, action: "a", expiresAtLedger: 1 }),
  submitPrepared: rec("submitPrepared", { action: "release", txHash: tx.txHash, tx, result: {} }),
  releaseDemo: rec("releaseDemo", () => {
    throw new PaidmarkContractError("HostError: Error(Contract, #19)");
  }),
  refund: rec("refund", { simulated: { ok: false, result: "InvoiceNotExpired" }, executed: null }),
  cancel: rec("cancel", (id, cancelCode) => {
    if (cancelCode !== CANCEL_OK) throw new HttpError(403, `cancel code missing or invalid for invoice ${id}`, "InvalidCancelCode");
    if (id === 1001) throw new HttpError(409, "invoice 1001 is Completed; only open invoices can be cancelled", "InvalidInvoiceState");
    if (id === 1002) throw new HttpError(403, "invoice 1002 was created by G...; only its creator can cancel it", "Unauthorized");
    return { invoiceId: id as number, txHash: tx.txHash, tx, refundedStroops: "891833334", payer: C, status: "Refunded" as const };
  }),
  reconcile: rec("reconcile", (id, input) => {
    if (id === 1001) throw new HttpError(409, "invoice 1001 is Completed, not Draft", "InvalidInvoiceState");
    if (id === 1004) throw new PaidmarkContractError("HostError: Error(Contract, #22)");
    if (id === 1005) throw new HttpError(409, "the escrow arbiter is not this API's sponsor", "ArbiterNotManaged");
    if (id === 1009) throw new HttpError(409, "every transfer was already reconciled", "TxAlreadyReconciled");
    if (id === 1008) throw new HttpError(403, "no transfers from the payer were found", "PayerNotVerified");
    return {
      invoiceId: id,
      muxedAddress: "W",
      payer: G,
      txRef: "cd".repeat(32),
      txHash: tx.txHash,
      tx,
      fundedStroops: "10",
      fundingMethod: "DirectReconcile",
      lockedRate: "1",
    } as never;
  }),
  depositBox: rec("depositBox", (id, payer) => {
    if (id === 1005) throw new HttpError(409, "invoice 1005 is bound to another payer", "Unauthorized");
    return { invoiceId: id, payer, address: C, paySymbol: "XLM", invoiceStatus: "Draft", balanceStroops: "0", dueStroops: "10", fundable: false, refundable: false } as never;
  }),
  fundFromBox: rec("fundFromBox", (id, input) => {
    if (id === 1004) throw new HttpError(422, "fund_from_box rejected in simulation: AmountTooLow", "AmountTooLow");
    const demo = (input as { mode: string }).mode === "demo-wallet";
    return {
      invoiceId: id,
      payer: G,
      depositBox: C,
      transfer: demo ? { txHash: "cd".repeat(32), explorerUrl: "x", amountStroops: "10", memo: null } : null,
      txHash: tx.txHash,
      tx,
      fundedStroops: "10",
      fundingMethod: "DepositBox",
      lockedRate: "1",
    } as never;
  }),
  refundBox: rec("refundBox", (id, payer) => {
    if (id === 1006) throw new HttpError(409, "invoice 1006 can still be paid", "DepositStillPayable");
    return { invoiceId: id, payer, depositBox: C, paySymbol: "XLM", refundedStroops: "10", txHash: tx.txHash, tx } as never;
  }),
  claimHeldShare: rec("claimHeldShare", (id, recipient) => ({ invoiceId: id, recipient, paySymbol: "USDC", paidStroops: "10", txHash: tx.txHash, tx }) as never),
  milestonePrepare: rec("milestonePrepare", (id, idx, action) => {
    if (id === 1001) throw new HttpError(409, "milestone already released", "MilestoneAlreadyReleased");
    return { requestId: "r", challengeHex32: "00".repeat(32), signer: C, action: `${action}(${id}, ${idx})`, expiresAtLedger: 1 };
  }),
  openOffer: rec("openOffer", (id) => {
    if (id === 1002) throw new HttpError(409, "open_offers rejected in simulation: SealedOfferMismatch", "SealedOfferMismatch");
    return { opened: { settled: true, txHash: "ab".repeat(32), tx: {} } } as never;
  }),
  settleLapsedDispute: rec("settleLapsedDispute", () => ({ txHash: "ab".repeat(32), tx: {}, receipt: { milestone_index: 0 } })),
  claimMilestone: rec("claimMilestone", (id) => {
    if (id === 1002) throw new HttpError(422, "claim_milestone_after_review rejected in simulation: MilestonePendingReview", "MilestonePendingReview");
    return { txHash: tx.txHash, tx, receipt: { milestone_index: 0 } };
  }),
  selfTest: rec("selfTest", { pass: true, passed: 5, total: 5, elapsedMs: 10, xlmSpent: "0" as const, checks: [] }),
  receipt: rec("receipt", async (id) => {
    if (id === 1015) throw new HttpError(409, "invoice 1015 is Draft; a verified receipt exists once it is funded", "ReceiptNotAvailable");
    if (id === 404) throw new HttpError(404, "invoice 404 not found", "InvoiceNotFound");
    const json = canonicalJson(receiptFixture);
    return {
      invoiceId: id as number,
      algorithm: "SHA-256" as const,
      version: receiptFixture.version,
      receipt: receiptFixture,
      canonicalJson: json,
      sha256: await sha256Hex(json),
      txs: { funding: "ab".repeat(32), releases: { "0": "cd".repeat(32) } },
      generatedAt: "2026-12-22T20:00:00.000Z",
    };
  }) as never,
  stats: rec("stats", async () => ({
    algorithm: "SHA-256",
    snapshot: snapshotFixture,
    sha256: await fingerprintOf(snapshotFixture),
    heartbeat: { file: "deployments/live-runs.json", recorded: 15, session: 0, validFingerprints: 15, passing: 15, runs: [] },
    generatedAt: "2026-12-22T20:00:00.000Z",
  })) as never,
  statsCheck: rec("statsCheck", async () => ({ ...runBody, fingerprint: await heartbeatFingerprint(runBody) })),
};

let server: Server;
let base = "";
let webDir = "";
let recoveryHtml = "";

beforeAll(async () => {
  webDir = mkdtempSync(join(tmpdir(), "paidmark-web-"));
  writeFileSync(join(webDir, "index.html"), '<!doctype html><div id="root"></div>');
  recoveryHtml = await renderRecoveryHtml({
    escrowContractId: C,
    networkPassphrase: "Test SDF Network ; September 2015",
    rpcUrl: "https://soroban-testnet.stellar.org",
    network: "testnet",
    invoices: [{ invoiceId: 1001, reference: "Test", muxedAddress: deriveInvoiceAddress(C, 1001) }],
    generatedAt: "2026-12-22T00:00:00Z",
  });
  writeFileSync(join(webDir, "recovery.html"), recoveryHtml);
  const app = createApp(stub, { webDist: webDir, recoveryHtml: join(webDir, "recovery.html"), writeLimitPerMinute: 1000 });
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

const get = (p: string) => fetch(base + p);
const post = (p: string, body?: unknown) =>
  fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

describe("read endpoints", () => {
  it("GET /api/health returns protocol 30 testnet and contracts", async () => {
    const r = await get("/api/health");
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ ok: true, protocolVersion: 30, network: "testnet", sponsorPublicKey: G });
    expect(j.contracts.escrow).toBe(C);
  });

  it("sets security headers", async () => {
    const r = await get("/api/health");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(r.headers.get("x-powered-by")).toBeNull();
  });

  it("GET /api/quote validates and forwards currency, amount and pay", async () => {
    const r = await get("/api/quote?currency=EUR&amount=100.5&pay=XLM");
    expect(r.status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "quote", args: ["EUR", "100.5", "XLM"] });
  });

  it.each([
    "/api/quote?currency=GBP&amount=1&pay=XLM",
    "/api/quote?currency=EUR&amount=-1&pay=XLM",
    "/api/quote?currency=EUR&amount=1.123456789&pay=XLM",
    "/api/quote?currency=EUR&amount=1&pay=BTC",
    "/api/quote?currency=EUR&amount=0&pay=XLM",
  ])("GET %s is rejected with 400", async (path) => {
    const r = await get(path);
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe("ValidationError");
  });

  it("GET /api/invoices/:id maps service 404s", async () => {
    expect((await get("/api/invoices/1001")).status).toBe(200);
    expect((await get("/api/invoices/404")).status).toBe(404);
    expect((await get("/api/invoices/abc")).status).toBe(400);
  });

  it("unknown API routes return JSON 404", async () => {
    const r = await get("/api/nope");
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "not found" });
  });
});

describe("passkey endpoints", () => {
  const pk = "04" + "ab".repeat(64);

  it("POST /api/passkey/deploy accepts a 65-byte uncompressed key", async () => {
    const r = await post("/api/passkey/deploy", { credentialIdHex: "0102", publicKeyHex65: pk });
    expect(r.status).toBe(200);
    expect(calls.at(-1)?.args[0]).toEqual({ credentialIdHex: "0102", publicKeyHex65: pk, fundTestXlm: true });
    expect((await r.json()).tx.userFeeStroops).toBe(0);
  });

  it("POST /api/passkey/deploy rejects compressed or short keys", async () => {
    expect((await post("/api/passkey/deploy", { credentialIdHex: "01", publicKeyHex65: "02" + "ab".repeat(64) })).status).toBe(400);
    expect((await post("/api/passkey/deploy", { credentialIdHex: "01", publicKeyHex65: "04ab" })).status).toBe(400);
    expect((await post("/api/passkey/deploy", { credentialIdHex: "zz", publicKeyHex65: pk })).status).toBe(400);
  });

  it("POST /api/passkey/verify requires a 32-byte challenge and 64-byte signature", async () => {
    const ok = await post("/api/passkey/verify", { accountAddress: C, challengeHex32: "00".repeat(32), ...sig });
    expect(ok.status).toBe(200);
    expect((await ok.json()).verified).toBe(true);
    const bad = await post("/api/passkey/verify", { accountAddress: C, challengeHex32: "00".repeat(31), ...sig, signatureHex64: "11".repeat(70) });
    expect(bad.status).toBe(400);
    const issues = (await bad.json()).issues.map((i: { path: string }) => i.path);
    expect(issues).toEqual(expect.arrayContaining(["challengeHex32", "signatureHex64"]));
  });

  it("POST /api/passkey/verify needs an account or a public key", async () => {
    const r = await post("/api/passkey/verify", { challengeHex32: "00".repeat(32), ...sig });
    expect(r.status).toBe(400);
  });

  it("POST /api/passkey/deploy forwards a valid RP ID for pinning", async () => {
    const r = await post("/api/passkey/deploy", { credentialIdHex: "0102", publicKeyHex65: pk, rpId: "localhost" });
    expect(r.status).toBe(200);
    expect(calls.at(-1)?.args[0]).toMatchObject({ rpId: "localhost" });
    for (const bad of ["", "bad host", "-x.example", "a".repeat(254), "x/y"]) {
      expect((await post("/api/passkey/deploy", { credentialIdHex: "0102", publicKeyHex65: pk, rpId: bad })).status).toBe(400);
    }
  });

  it("POST /api/passkey/verify accepts an RP ID and maps RpIdMismatch (#26) to 422", async () => {
    const ok = await post("/api/passkey/verify", { publicKeyHex65: pk, rpId: "paidmark.local", challengeHex32: "00".repeat(32), ...sig });
    expect(ok.status).toBe(200);
    expect(calls.at(-1)?.args[0]).toMatchObject({ rpId: "paidmark.local" });
    const mismatch = await post("/api/passkey/verify", { publicKeyHex65: pk, rpId: "paidmark.local", challengeHex32: "ee".repeat(32), ...sig });
    expect(mismatch.status).toBe(422);
    const j = await mismatch.json();
    expect(j.code).toBe("RpIdMismatch");
    expect(j.contractErrorCode).toBe(26);
  });

  it("rejects malformed JSON bodies", async () => {
    const r = await fetch(base + "/api/passkey/deploy", { method: "POST", headers: { "content-type": "application/json" }, body: "{bad" });
    expect(r.status).toBe(400);
  });
});

describe("CAP-71 guardian recovery endpoints", () => {
  const pk = "04" + "ab".repeat(64);
  const newPk = "04" + "cd".repeat(64);

  it("POST /api/passkey/deploy forwards enableGuardian and an explicit guardian", async () => {
    const r = await post("/api/passkey/deploy", { credentialIdHex: "0102", publicKeyHex65: pk, enableGuardian: true });
    expect(r.status).toBe(200);
    expect(calls.at(-1)?.args[0]).toEqual({ credentialIdHex: "0102", publicKeyHex65: pk, fundTestXlm: true, enableGuardian: true });
    const j = await r.json();
    expect(j).toMatchObject({ guardian: G, guardianIsApiGuardian: true });
    expect(j.recoveryCode).toMatch(/^[0-9a-f]{32}$/);
    const explicit = await post("/api/passkey/deploy", { credentialIdHex: "0102", publicKeyHex65: pk, guardian: C });
    expect(explicit.status).toBe(200);
    expect(calls.at(-1)?.args[0]).toMatchObject({ guardian: C });
    expect((await post("/api/passkey/deploy", { credentialIdHex: "0102", publicKeyHex65: pk, guardian: "nope" })).status).toBe(400);
    expect((await post("/api/passkey/deploy", { credentialIdHex: "0102", publicKeyHex65: pk, enableGuardian: "yes" })).status).toBe(400);
  });

  it("GET /api/passkey/:accountId returns the active credential, RP ID pin and guardian", async () => {
    const r = await get(`/api/passkey/${C}`);
    expect(r.status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "getPasskey", args: [C] });
    expect(await r.json()).toMatchObject({ accountId: C, credentialIdHex: "0102", guardian: G, guardianIsApiGuardian: true, rotationCount: 0 });
    expect((await get(`/api/passkey/${G}`)).status).toBe(400);
    expect((await get("/api/passkey/CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA")).status).toBe(404);
  });

  it("POST /api/passkey/recover proposes the new key and says when it takes over", async () => {
    const body = { accountId: C, newCredentialId: "a1b2c3", newPublicKey: newPk, newRpId: "localhost", recoveryCode: "ab".repeat(16) };
    const r = await post("/api/passkey/recover", body);
    expect(r.status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "recoverPasskey", args: [body] });
    const j = await r.json();
    expect(j).toMatchObject({ accountId: C, newCredentialId: "a1b2c3", oldCredentialId: "0102", readyAt: 1_800_000_000, waitSecs: 60, txHash: tx.txHash });
  });

  it("finishes and stops a recovery, both only for a passkey account", async () => {
    expect(await (await post("/api/passkey/recover/finish", { accountId: C })).json()).toMatchObject({ accountId: C, rotationCount: 1 });
    expect(calls.filter((c) => c.name === "finishRecovery").at(-1)?.args).toEqual([C]);
    expect(await (await post("/api/passkey/recover/cancel/prepare", { accountId: C })).json()).toMatchObject({ requestId: "r", signer: C });
    expect((await post("/api/passkey/recover/cancel/submit", { requestId: PREPARED, ...sig })).status).toBe(200);
    for (const path of ["finish", "cancel/prepare"]) expect((await post(`/api/passkey/recover/${path}`, { accountId: G })).status).toBe(400);
  });

  it("POST /api/passkey/recover validates its body before calling the service", async () => {
    const before = calls.length;
    const good = { accountId: C, newCredentialId: "a1", newPublicKey: newPk, recoveryCode: "ab".repeat(16) };
    for (const bad of [
      {},
      { ...good, accountId: G },
      { ...good, newPublicKey: "02" + "cd".repeat(64) },
      { ...good, newPublicKey: "04cd" },
      { ...good, newCredentialId: "" },
      { ...good, newRpId: "bad host" },
      { ...good, recoveryCode: "short" },
      { accountId: C, newCredentialId: "a1", newPublicKey: newPk },
    ]) {
      const r = await post("/api/passkey/recover", bad);
      expect(r.status).toBe(400);
      expect((await r.json()).code).toBe("ValidationError");
    }
    expect(calls.length).toBe(before);
  });

  it("POST /api/passkey/recover maps a wrong recovery code to 403", async () => {
    const r = await post("/api/passkey/recover", { accountId: C, newCredentialId: "a1", newPublicKey: newPk, recoveryCode: "00".repeat(16) });
    expect(r.status).toBe(403);
    expect((await r.json()).code).toBe("InvalidRecoveryCode");
  });
});

describe("cancel endpoint", () => {
  it("POST /api/invoices/:id/cancel calls cancel_invoice through the service with the cancel code", async () => {
    const r = await post("/api/invoices/1003/cancel", { cancelCode: CANCEL_OK });
    expect(r.status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "cancel", args: [1003, CANCEL_OK] });
    expect(await r.json()).toMatchObject({ invoiceId: 1003, status: "Refunded", refundedStroops: "891833334" });
  });

  it("POST /api/invoices/:id/cancel without a cancel code is 403 InvalidCancelCode and never reaches the service", async () => {
    for (const body of [undefined, {}, { cancelCode: "" }, { cancelCode: "short" }, { cancelCode: "zz".repeat(16) }]) {
      const before = calls.length;
      const r = await post("/api/invoices/1003/cancel", body);
      expect(r.status).toBe(403);
      expect((await r.json()).code).toBe("InvalidCancelCode");
      expect(calls.slice(before).some((c) => c.name === "cancel")).toBe(false);
    }
  });

  it("POST /api/invoices/:id/cancel with a wrong cancel code is 403 InvalidCancelCode (showcase #1003)", async () => {
    const r = await post("/api/invoices/1003/cancel", { cancelCode: "ab".repeat(16) });
    expect(r.status).toBe(403);
    expect((await r.json()).code).toBe("InvalidCancelCode");
  });

  it("POST /api/invoices/:id/cancel maps closed invoices (409), foreign creators (403) and bad ids (400)", async () => {
    const done = await post("/api/invoices/1001/cancel", { cancelCode: CANCEL_OK });
    expect(done.status).toBe(409);
    expect((await done.json()).code).toBe("InvalidInvoiceState");
    const foreign = await post("/api/invoices/1002/cancel", { cancelCode: CANCEL_OK });
    expect(foreign.status).toBe(403);
    expect((await foreign.json()).code).toBe("Unauthorized");
    expect((await post("/api/invoices/abc/cancel", { cancelCode: CANCEL_OK })).status).toBe(400);
  });

  it("POST /api/invoices/:id/refund needs the cancel code only with execute: true", async () => {
    expect((await post("/api/invoices/1003/refund", { execute: false })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "refund", args: [1003, false] });
    const before = calls.length;
    const r = await post("/api/invoices/1003/refund", { execute: true });
    expect(r.status).toBe(403);
    expect((await r.json()).code).toBe("InvalidCancelCode");
    expect(calls.length).toBe(before);
    expect((await post("/api/invoices/1003/refund", { execute: true, cancelCode: CANCEL_OK })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "refund", args: [1003, true, CANCEL_OK] });
  });
});
describe("invoice endpoints", () => {
  const invoice = {
    reference: "Q4 Design Retainer",
    currency: "EUR",
    amount: "250",
    pay: "XLM",
    milestones: [
      { label: "Delivery", bps: 5000 },
      { label: "Sign-off", bps: 5000 },
    ],
  };

  it("POST /api/invoices/create applies defaults and returns the cancel code once", async () => {
    const r = await post("/api/invoices/create", invoice);
    expect(r.status).toBe(200);
    expect(calls.at(-1)?.args[0]).toMatchObject({ slippageBps: 150, expiryDays: 30 });
    expect((await r.json()).cancelCode).toBe(CANCEL_OK);
  });

  it("refuses dates that contradict each other", () => {
    const base = { reference: "INV-1", currency: "EUR", amount: "10", pay: "EURC", milestones: [{ label: "All", bps: 10_000 }] };
    const problems = (over: object) => createInvoiceSchema.safeParse({ ...base, ...over }).error?.issues.map((i) => i.path[0]) ?? [];
    expect(problems({ earlyDays: 10, earlyBps: 200, dueDays: 14, lateBps: 500 })).toEqual([]);
    expect(problems({ dueDays: 14 })).toEqual([]);
    expect(problems({ earlyDays: 10 })).toEqual(["earlyDays"]);
    expect(problems({ earlyDays: 15, earlyBps: 200, dueDays: 14 })).toEqual(["earlyDays"]);
    expect(problems({ earlyDays: 30, earlyBps: 200 })).toEqual(["earlyDays"]);
    // The last days a document names come as moments.
    const inDays = (n: number) => Math.floor(Date.now() / 1000) + n * 86_400;
    expect(problems({ earlyUntil: inDays(7), earlyBps: 200, dueAt: inDays(14) })).toEqual([]);
    expect(problems({ earlyUntil: inDays(15), earlyBps: 200, dueAt: inDays(14) })).toEqual(["earlyDays"]);
    expect(problems({ dueAt: inDays(-1) })).toEqual(["dueAt"]);
    expect(problems({ dueAt: inDays(14), dueDays: 14 })).toEqual(["dueAt"]);
    expect(problems({ lateBps: 500 })).toEqual(["dueDays"]);
    expect(problems({ dueDays: 30 })).toEqual(["dueDays"]);
    expect(problems({ dueDays: 14, lateBps: 2501 })).toEqual(["lateBps"]);
  });

  it("POST /api/invoices/create validates slippage, currency, addresses and sizes", async () => {
    expect((await post("/api/invoices/create", { ...invoice, slippageBps: 1001 })).status).toBe(400);
    expect((await post("/api/invoices/create", { ...invoice, currency: "JPY" })).status).toBe(400);
    expect((await post("/api/invoices/create", { ...invoice, splits: [{ recipient: "not-an-address", bps: 10000 }] })).status).toBe(400);
    expect((await post("/api/invoices/create", { ...invoice, milestones: [] })).status).toBe(400);
    expect((await post("/api/invoices/create", { ...invoice, reference: "x".repeat(65) })).status).toBe(400);
    expect((await post("/api/invoices/create", { ...invoice, amount: "2000000" })).status).toBe(400);
    expect((await post("/api/invoices/create", { ...invoice, payer: G })).status).toBe(200);
  });

  it("fund and release prepare/submit flows validate their bodies", async () => {
    expect((await post("/api/invoices/1001/fund/prepare", { payer: C })).status).toBe(200);
    expect((await post("/api/invoices/1001/fund/prepare", { payer: G })).status).toBe(200);
    expect((await post("/api/invoices/1001/fund/prepare", { payer: "not an account" })).status).toBe(400);
    expect((await post("/api/invoices/1001/release/prepare", { milestoneIndex: 0 })).status).toBe(200);
    expect((await post("/api/invoices/1001/release/prepare", { milestoneIndex: 9 })).status).toBe(400);
    const id = "123e4567-e89b-42d3-a456-426614174000";
    expect((await post("/api/invoices/1001/release/submit", { requestId: id, ...sig })).status).toBe(200);
    expect((await post("/api/invoices/1001/fund/submit", { requestId: "nope", ...sig })).status).toBe(400);
    const walletSignatureBase64 = Buffer.alloc(64, 1).toString("base64");
    expect((await post("/api/invoices/1001/fund/submit", { requestId: id, walletSignatureBase64 })).status).toBe(200);
    expect((await post("/api/invoices/1001/release/submit", { requestId: id, walletSignatureBase64: "AAAA" })).status).toBe(400);
  });

  it("maps contract errors to 422 with the PaidmarkError name", async () => {
    const r = await post("/api/invoices/1001/release", { milestoneIndex: 0, mode: "demo" });
    expect(r.status).toBe(422);
    const j = await r.json();
    expect(j.code).toBe("MilestoneAlreadyReleased");
    expect(j.contractErrorCode).toBe(19);
  });

  it("upstream errors thrown as plain objects never serialize as [object Object]", async () => {
    const expected: Record<number, string> = {
      1501: "rpc internal error (code -32603)",
      1502: "nested upstream failure",
      1503: '{"status":503,"extras":{"result_codes":{"transaction":"tx_bad_seq"}}}',
      1504: "unknown Object error",
    };
    for (const [id, message] of Object.entries(expected)) {
      const r = await post(`/api/invoices/${id}/fund-demo`);
      expect(r.status).toBe(502);
      const j = await r.json();
      expect(j).toEqual({ error: message, code: "UpstreamError" });
      expect(JSON.stringify(j)).not.toContain("[object Object]");
    }
  });

  it("POST fund-demo, refund and self-test call the service", async () => {
    expect((await post("/api/invoices/1003/fund-demo")).status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "fundDemo", args: [1003, undefined] });
    expect((await post("/api/invoices/1003/fund-demo", { pay: "EURC" })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "fundDemo", args: [1003, "EURC"] });
    expect((await post("/api/invoices/1003/fund-demo", { pay: "BTC" })).status).toBe(400);
    expect((await post("/api/invoices/1003/refund", {})).status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "refund", args: [1003, false] });
    const st = await post("/api/self-test");
    expect((await st.json()).passed).toBe(5);
  });
});

describe("deposit box endpoints", () => {
  it("GET deposit-box needs a valid payer and answers the address with its balance", async () => {
    const r = await fetch(`${base}/api/invoices/1006/deposit-box?payer=${G}`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ address: C, payer: G, fundable: false });
    expect(calls.at(-1)).toEqual({ name: "depositBox", args: [1006, G, undefined] });
    expect((await fetch(`${base}/api/invoices/1006/deposit-box`)).status).toBe(400);
    expect((await fetch(`${base}/api/invoices/1006/deposit-box?payer=nope`)).status).toBe(400);
    expect((await fetch(`${base}/api/invoices/1005/deposit-box?payer=${G}`)).status).toBe(409);
  });

  it("POST fund-from-box forwards both modes and validates them", async () => {
    const demo = await post("/api/invoices/1006/fund-from-box", { mode: "demo-wallet" });
    expect(demo.status).toBe(200);
    expect((await demo.json()).transfer.memo).toBeNull();
    const sent = await post("/api/invoices/1007/fund-from-box", { mode: "already-sent", payer: G });
    expect(await sent.json()).toMatchObject({ fundingMethod: "DepositBox", transfer: null });
    expect(calls.at(-1)).toEqual({ name: "fundFromBox", args: [1007, { mode: "already-sent", payer: G }] });
    for (const body of [undefined, {}, { mode: "steal" }, { mode: "already-sent" }, { mode: "already-sent", payer: "not-an-address" }]) {
      expect((await post("/api/invoices/1006/fund-from-box", body)).status).toBe(400);
    }
    const low = await post("/api/invoices/1004/fund-from-box", { mode: "already-sent", payer: G });
    expect([low.status, (await low.json()).code]).toEqual([422, "AmountTooLow"]);
  });

  it("POST refund-box returns the balance, or 409 while the invoice is payable", async () => {
    expect((await post("/api/invoices/1007/refund-box", { payer: G })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "refundBox", args: [1007, G] });
    expect((await (await post("/api/invoices/1006/refund-box", { payer: G })).json()).code).toBe("DepositStillPayable");
    expect((await post("/api/invoices/1007/refund-box", {})).status).toBe(400);
  });
});

describe("seller check endpoint", () => {
  it("vouches for the demo relayer itself, and refuses names that are not public", async () => {
    const get = (q: string) => fetch(`${base}/api/seller-check?${q}`, { headers: { "x-forwarded-host": "paidmark.example.com" } });
    expect(await (await get(`account=${G}`)).json()).toMatchObject({ domain: "paidmark.example.com", status: "verified" });
    expect(await (await get(`account=${C}&domain=paidmark.example.com`)).json()).toMatchObject({ status: "mismatch" });
    expect(await (await get(`account=${C}`)).json()).toMatchObject({ domain: null, status: "none" });
    expect((await get(`account=${C}&domain=localhost`)).status).toBe(400);
    const toml = await fetch(`${base}/.well-known/stellar.toml`);
    expect(toml.headers.get("access-control-allow-origin")).toBe("*");
    expect(await toml.text()).toContain(`ACCOUNTS = ["${G}"]`);
  });
});

describe("a share that waits for its recipient", () => {
  it("POST claim-held-share forwards the recipient", async () => {
    const sent = await post("/api/invoices/1007/claim-held-share", { recipient: G });
    expect([sent.status, (await sent.json()).paidStroops]).toEqual([200, "10"]);
    expect(calls.at(-1)).toEqual({ name: "claimHeldShare", args: [1007, G] });
    expect((await post("/api/invoices/1007/claim-held-share", { recipient: "nobody" })).status).toBe(400);
  });
});

describe("external wallet reconcile endpoint", () => {
  it("POST /api/invoices/:id/reconcile forwards the payer", async () => {
    const sent = await post("/api/invoices/1007/reconcile", { payer: G });
    expect(sent.status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "reconcile", args: [1007, { payer: G }] });
    expect((await sent.json()).fundingMethod).toBe("DirectReconcile");
  });

  it("POST /api/invoices/:id/reconcile validates payer and invoice id", async () => {
    const before = calls.length;
    for (const body of [{ payer: "not-an-address" }, { payer: deriveInvoiceAddress(C, 1) }]) {
      const r = await post("/api/invoices/1006/reconcile", body);
      expect(r.status).toBe(400);
      expect((await r.json()).code).toBe("ValidationError");
    }
    expect((await post("/api/invoices/abc/reconcile", {})).status).toBe(400);
    expect((await post("/api/invoices/0/reconcile", {})).status).toBe(400);
    expect(calls.length).toBe(before);
  });

  it("POST /api/invoices/:id/reconcile maps state conflicts to 409 and AmountTooLow (#22) to 422", async () => {
    const done = await post("/api/invoices/1001/reconcile", {});
    expect(done.status).toBe(409);
    expect((await done.json()).code).toBe("InvalidInvoiceState");
    const none = await post("/api/invoices/1004/reconcile", {});
    expect(none.status).toBe(422);
    const j = await none.json();
    expect(j.code).toBe("AmountTooLow");
    expect(j.contractErrorCode).toBe(22);
  });
});

describe("arbiter reconcile authorization", () => {
  it("maps an unmanaged arbiter and a reused tx_ref to 409 and an unverified payer (PayerNotVerified) to 403", async () => {
    const foreign = await post("/api/invoices/1005/reconcile", { payer: G });
    expect(foreign.status).toBe(409);
    expect((await foreign.json()).code).toBe("ArbiterNotManaged");
    const reused = await post("/api/invoices/1009/reconcile", { payer: G });
    expect(reused.status).toBe(409);
    expect((await reused.json()).code).toBe("TxAlreadyReconciled");
    const unverified = await post("/api/invoices/1008/reconcile", { payer: G });
    expect(unverified.status).toBe(403);
    expect((await unverified.json()).code).toBe("PayerNotVerified");
  });
});
describe("contractor review window endpoints", () => {
  it("deliver, dispute and resolve prepare route to milestonePrepare with the action and validate the index", async () => {
    const d = await post("/api/invoices/1003/milestones/1/deliver/prepare", { fileHash: "ab".repeat(32) });
    expect(d.status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "milestonePrepare", args: [1003, 1, "deliver", { fileHash: "ab".repeat(32) }] });
    const x = await post("/api/invoices/1003/milestones/0/dispute/prepare");
    expect(x.status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "milestonePrepare", args: [1003, 0, "dispute", {}] });
    const r = await post("/api/invoices/1003/milestones/0/resolve/prepare", { payStudio: false });
    expect(r.status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "milestonePrepare", args: [1003, 0, "resolve", { payStudio: false }] });
    expect((await post("/api/invoices/1003/milestones/0/offer/prepare", { side: "client", studioBps: 6000 })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "milestonePrepare", args: [1003, 0, "offer", { side: "client", studioBps: 6000 }] });
    expect((await post("/api/invoices/1003/milestones/0/offer/prepare", { side: "client", studioBps: 10_001 })).status).toBe(400);
    expect((await post("/api/invoices/1003/settle-dispute")).status).toBe(200);
    expect((await post("/api/invoices/1003/milestones/0/seal/prepare", { side: "studio", seal: "ab".repeat(32) })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "milestonePrepare", args: [1003, 0, "seal", { side: "studio", seal: "ab".repeat(32) }] });
    expect((await post("/api/invoices/1003/milestones/0/seal/prepare", { side: "studio", seal: "ab" })).status).toBe(400);
    const open = { side: "client", studioBps: 6500, salt: "07".repeat(32) };
    expect(await (await post("/api/invoices/1003/milestones/0/open-offers", open)).json()).toMatchObject({ opened: { settled: true } });
    expect(calls).toContainEqual({ name: "openOffer", args: [1003, 0, "client", 6500, "07".repeat(32)] });
    expect((await post("/api/invoices/1003/milestones/0/open-offers", { ...open, salt: "07" })).status).toBe(400);
    expect((await post("/api/invoices/1002/milestones/0/open-offers", open)).status).toBe(409);
    expect(calls).toContainEqual({ name: "settleLapsedDispute", args: [1003] });
    expect((await post("/api/invoices/1003/milestones/0/resolve/prepare")).status).toBe(400);
    expect((await post("/api/invoices/1003/milestones/9/deliver/prepare", { fileHash: "ab".repeat(32) })).status).toBe(400);
    expect((await post("/api/invoices/1003/milestones/1/deliver/prepare")).status).toBe(400);
    expect((await post("/api/invoices/1001/milestones/0/deliver/prepare", { fileHash: "ab".repeat(32) })).status).toBe(409);
    const sub = await post("/api/invoices/1003/milestones/submit", { requestId: "nope" });
    expect(sub.status).toBe(400);
  });

  it("pays for an opened file with the client's secret, and carries the proof of a bad piece", async () => {
    const secret = "5c".repeat(32);
    expect((await post("/api/invoices/1003/milestones/0/settle", { secret })).status).toBe(200);
    expect(calls).toContainEqual({ name: "settleDelivery", args: [1003, 0, secret] });
    expect((await post("/api/invoices/1003/milestones/0/settle")).status).toBe(200);
    expect(calls).toContainEqual({ name: "settleDelivery", args: [1003, 0, null] });
    expect((await post("/api/invoices/1003/milestones/0/settle", { secret: "5c" })).status).toBe(400);

    const bad = { piece: 7, sealed: Buffer.alloc(4096, 1).toString("base64"), plainHash: "aa".repeat(32), path: ["bb".repeat(32), "cc".repeat(32)] };
    expect(await (await post("/api/invoices/1003/milestones/0/bad-piece", bad)).json()).toMatchObject({ returnedStroops: "10" });
    const sent = calls.filter((c) => c.name === "proveBadPiece").at(-1)!.args[2] as { piece: number; sealed: Uint8Array; path: Uint8Array[] };
    expect([sent.piece, sent.sealed.length, sent.path.map((h) => h[0])]).toEqual([7, 4096, [0xbb, 0xcc]]);
    for (const wrong of [{ ...bad, sealed: Buffer.alloc(5000).toString("base64") }, { ...bad, path: ["bb"] }, { ...bad, piece: -1 }]) {
      expect((await post("/api/invoices/1003/milestones/0/bad-piece", wrong)).status).toBe(400);
    }
  });

  it("claim relays claim_milestone_after_review and maps review errors to 422", async () => {
    const ok = await post("/api/invoices/1003/milestones/0/claim");
    expect(ok.status).toBe(200);
    expect(calls.filter((c) => c.name === "claimMilestone").at(-1)).toEqual({ name: "claimMilestone", args: [1003, 0] });
    const early = await post("/api/invoices/1002/milestones/0/claim");
    expect(early.status).toBe(422);
    expect((await early.json()).code).toBe("MilestonePendingReview");
  });
});
describe("verified receipts and live stats", () => {
  it("GET /api/invoices/:id/receipt returns the canonical receipt and a SHA-256 that matches its bytes", async () => {
    const r = await get("/api/invoices/1001/receipt");
    expect(r.status).toBe(200);
    expect(calls.at(-1)).toEqual({ name: "receipt", args: [1001] });
    const j = await r.json();
    expect(j.algorithm).toBe("SHA-256");
    expect(j.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(j.canonicalJson).toBe(canonicalJson(j.receipt));
    expect(await sha256Hex(j.canonicalJson)).toBe(j.sha256);
    expect(j.receipt.muxedAddress).toBe(deriveInvoiceAddress(C, 1001));
  });

  it("GET /api/invoices/:id/receipt maps Draft (409), unknown (404) and invalid ids (400)", async () => {
    const draft = await get("/api/invoices/1015/receipt");
    expect(draft.status).toBe(409);
    expect((await draft.json()).code).toBe("ReceiptNotAvailable");
    expect((await get("/api/invoices/404/receipt")).status).toBe(404);
    expect((await get("/api/invoices/abc/receipt")).status).toBe(400);
  });

  it("GET /api/stats returns the snapshot, its SHA-256 and the heartbeat summary", async () => {
    const r = await get("/api/stats");
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.sha256).toBe(await fingerprintOf(j.snapshot));
    expect(j.snapshot.strandedStroops).toBe("0");
    expect(j.heartbeat.recorded).toBeGreaterThanOrEqual(15);
  });

  it("POST /api/stats/check runs one heartbeat with a verifiable fingerprint and is rate limited as a write", async () => {
    const r = await post("/api/stats/check");
    expect(r.status).toBe(200);
    expect(calls.at(-1)?.name).toBe("statsCheck");
    const run = await r.json();
    expect(run).toMatchObject({ source: "api", pass: true, xlmSpent: "0" });
    expect(await verifyHeartbeatRun(run)).toBe(true);
    expect((await get("/api/stats/check")).status).toBe(404);

    const app = createApp(stub, { writeLimitPerMinute: 1 });
    const s = app.listen(0, "127.0.0.1");
    await new Promise((res) => s.once("listening", res));
    const b = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const codes = [];
    for (let i = 0; i < 2; i++) codes.push((await fetch(`${b}/api/stats/check`, { method: "POST" })).status);
    s.close();
    expect(codes).toEqual([200, 429]);
  });
});

describe("offline recovery page", () => {
  it("GET /recovery serves the 0-CDN page with its own lockdown CSP header", async () => {
    const r = await get("/recovery");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/text\/html/);
    const csp = r.headers.get("content-security-policy") ?? "";
    expect(csp).toMatch(/^default-src 'none'; script-src 'sha256-/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("'self'");
    expect(r.headers.get("content-disposition")).toBeNull();
    const html = await r.text();
    expect(html).toBe(recoveryHtml);
    expect(auditRecoveryHtml(html).ok).toBe(true);
  });

  it("GET /recovery?download=1 and the .html path download the file", async () => {
    for (const p of ["/recovery?download=1", "/recovery/paidmark-refund-exit.html"]) {
      const r = await get(p);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-disposition")).toMatch(/^attachment; filename="?paidmark-refund-exit\.html"?$/);
    }
  });
});

describe("static hosting and rate limiting", () => {
  it("serves the SPA for non-API paths", async () => {
    for (const p of ["/", "/escrow/1001", "/?invoice=1003", "/?receipt=1001", "/?view=stats", "/?mode=technical"]) {
      const r = await get(p);
      expect(r.status).toBe(200);
      expect(await r.text()).toContain('<div id="root">');
    }
  });

  it("limits write requests per IP", async () => {
    const app = createApp(stub, { writeLimitPerMinute: 2 });
    const s = app.listen(0, "127.0.0.1");
    await new Promise((r) => s.once("listening", r));
    const b = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await fetch(`${b}/api/self-test`, { method: "POST" })).status);
    s.close();
    expect(codes).toEqual([200, 200, 429]);
  });

  it("limits outbound network lookups per IP", async () => {
    const app = createApp(
      {
        ...stub,
        anchorTransaction: rec("anchorTransaction", { id: "00000000-0000-4000-8000-000000000001", status: "completed" } as never),
        cctpAttestation: rec("cctpAttestation", { sourceDomain: 6, txHash: "ab".repeat(32), status: 200, messages: [] } as never),
      },
      { writeLimitPerMinute: 2 },
    );
    const s = app.listen(0, "127.0.0.1");
    await new Promise((r) => s.once("listening", r));
    const b = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    try {
      const sellerCodes = [];
      for (let i = 0; i < 3; i++) {
        sellerCodes.push((await fetch(`${b}/api/seller-check?account=${G}&domain=example.com&fresh=1`)).status);
      }
      expect(sellerCodes).toEqual([200, 200, 429]);

      const anchorCodes = [];
      for (let i = 0; i < 3; i++) {
        anchorCodes.push(
          (
            await fetch(`${b}/api/anchor/sep24/transaction`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                token: "aaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbb.cccccccccccccccc",
                id: "00000000-0000-4000-8000-000000000001",
              }),
            })
          ).status,
        );
      }
      expect(anchorCodes).toEqual([200, 200, 429]);

      const cctpCodes = [];
      for (let i = 0; i < 3; i++) {
        cctpCodes.push((await fetch(`${b}/api/cctp/attestation/6/0x${"ab".repeat(32)}`)).status);
      }
      expect(cctpCodes).toEqual([200, 200, 429]);
    } finally {
      s.close();
    }
  });
});

describe("env loader", () => {
  it("loads .env values without overriding existing variables", () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmark-env-"));
    const file = join(dir, ".env");
    writeFileSync(file, "# comment\nPAIDMARK_TEST_A=one\nPAIDMARK_TEST_B=\"two\"\nnot a pair\n");
    process.env.PAIDMARK_TEST_B = "kept";
    expect(loadDotEnv(file)).toBe(1);
    expect(process.env.PAIDMARK_TEST_A).toBe("one");
    expect(process.env.PAIDMARK_TEST_B).toBe("kept");
    expect(loadDotEnv(join(dir, "missing.env"))).toBe(0);
  });
});
