import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type express from "express";
import type { ApiService, HealthInfo, StateInfo } from "../src/types.js";

export const C = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
export const G = "GBS4CXNTZZC2IUN64LUMTPNZMUDAQBCA3ETK5NATSYVMV4YZYTUIXA2M";
export const TX_HASH = "ab".repeat(32);
export const PREPARE_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

export const tx = {
  txHash: TX_HASH,
  ledger: 1,
  explorerUrl: "x",
  cpuInstructions: 5,
  checkAuthCpuInstructions: 3,
  feeBumped: true,
  feeSource: G,
  feeSponsoredStroops: 100,
  userFeeStroops: 0 as const,
};

export const health: HealthInfo = {
  ok: true,
  protocolVersion: 30,
  network: "testnet",
  sponsorPublicKey: G,
  channelPublicKey: G,
  demoPayerAccount: C,
  externalWalletAccount: G,
  contracts: {
    fxGuard: "CCWIB2RMYGW3AZDJT7BAVE5XFGSFYRNFIG2CYKRAKGSPR4Y4XTQWAZLS",
    accountFactory: "CCMKHMRFC367TWH7EDCDQD4RP3L5JXOQMSX64LOEGYWJ2JQTKTOBGLPG",
    escrow: "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2",
    passkeyAccountWasmHash: "d258a5b30238e3387b9eb41758ebc7fba8715296061a886ecc0f14f3fd28c856",
    reflectorOracle: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
    nativeXlmSac: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    usdcSac: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  },
};

/** A minimal state snapshot; `seq` lets tests tell loads apart. */
export const stateOf = (seq: number): StateInfo =>
  ({
    network: "testnet",
    ledger: { sequence: seq, protocolVersion: 30 },
    invoices: [{ id: "1001", status: "Completed" }, { id: "1003", status: "Funded" }],
    fetchedAt: `2026-12-22T20:00:${String(seq % 60).padStart(2, "0")}.000Z`,
  }) as unknown as StateInfo;

/** Service stub: every method resolves to a plausible value; override what a test needs. */
export function makeService(overrides: Partial<ApiService> = {}): ApiService {
  const base: ApiService = {
    health: () => health,
    state: async () => stateOf(1),
    quote: async () => ({}) as never,
    getInvoice: async (id) => ({ invoice: { id: String(id), status: "Funded", milestones: [{ label: "a", bps: 10000 }], released_amount: "0", pay_symbol: "XLM" } }) as never,
    deployPasskey: async () => ({ accountAddress: C, alreadyExisted: false, rpIdHashHex: null, guardian: null, guardianIsApiGuardian: false, recoveryCode: null, tx, txHash: TX_HASH, feeSponsoredStroops: 100, fundingTxHash: null, fundedXlm: null }),
    getPasskey: async (accountId) => ({ accountId, credentialIdHex: "01", publicKeyHex: "04" + "ab".repeat(64), rpIdHashHex: null, guardian: G, guardianIsApiGuardian: true, recoveryDelaySecs: 60, requireVerification: false, recovery: null, authCount: 0, rotationCount: 0, createdLedger: 1 }),
    recoverPasskey: async (input) => ({ txHash: TX_HASH, accountId: input.accountId, newCredentialId: input.newCredentialId, oldCredentialId: "01", newPublicKey: input.newPublicKey, guardian: G, readyAt: 1, waitSecs: 60, tx }),
    finishRecovery: async (accountId) => ({ accountId, newCredentialId: "02", rotationCount: 1, txHash: TX_HASH, tx }),
    prepareCancelRecovery: async () => ({ requestId: PREPARE_ID, challengeHex32: "00".repeat(32), signer: C, action: "cancel_recovery", expiresAtLedger: 1 }),
    settleDelivery: async () => ({ txHash: TX_HASH, tx, receipt: { milestone_index: 0 } as never }),
    proveBadPiece: async () => ({ txHash: TX_HASH, tx, returnedStroops: "1" }),
    followAward: async () => undefined,
    verifyPasskey: async () => ({ verified: true, cpuInstructions: 1, method: "m", contractId: C }),
    createInvoice: async () => ({ invoiceId: 1026, muxedAddress: "WAAA", txHash: TX_HASH, tx, quote: {} as never }),
    fundDemo: async () => ({ txHash: TX_HASH, tx, muxedAddress: "WAAA", fundedStroops: "2403854309", lockedRate: "96154172", topUpTxHash: null }),
    fundWarm: async () => ({ topUpTxHash: null }),
    fundPrepare: async () => ({ requestId: "r", challengeHex32: "00".repeat(32), signer: C, action: "a", expiresAtLedger: 1 }),
    releasePrepare: async () => ({ requestId: "r", challengeHex32: "00".repeat(32), signer: C, action: "a", expiresAtLedger: 1 }),
    submitPrepared: async () => ({ action: "release", txHash: TX_HASH, tx, result: { milestone_index: 1 } }),
    releaseDemo: async () => ({ txHash: TX_HASH, tx, receipt: {} }),
    refund: async (_id, execute) => ({
      simulated: { ok: true, result: "ok" },
      executed: execute ? { txHash: TX_HASH, tx, refundedStroops: "100000000" } : null,
    }),
    cancel: async (id) => ({ invoiceId: id, txHash: TX_HASH, tx, refundedStroops: "100000000", payer: C, status: "Refunded" as const }),
    prepareCreate: async (input) => ({
      requestId: PREPARE_ID,
      prepareId: PREPARE_ID,
      challengeHex32: "11".repeat(32),
      challengeBase64Url: Buffer.from("11".repeat(32), "hex").toString("base64url"),
      signer: input.creatorAccount,
      action: "create_invoice(#1030)",
      expiresAtLedger: 1,
    }),
    submitCreate: async () => ({ invoiceId: 1030, muxedAddress: "WAAA", creator: C, txHash: TX_HASH, tx, quote: {} as never }),
    prepareCancel: async (id) => ({
      requestId: PREPARE_ID,
      prepareId: PREPARE_ID,
      challengeHex32: "22".repeat(32),
      challengeBase64Url: Buffer.from("22".repeat(32), "hex").toString("base64url"),
      signer: C,
      action: `cancel_invoice(${id})`,
      expiresAtLedger: 1,
    }),
    requote: async (id) => ({ invoiceId: id, txHash: TX_HASH, tx, paySymbol: "XLM", previousPayAmountStroops: "50000000", quotedPayAmountStroops: "54000000", quotedFxRateE7: "108000000", authorizedBy: "relayer-cancel-code" as const }),
    prepareRequote: async (id) => ({
      requestId: PREPARE_ID,
      prepareId: PREPARE_ID,
      challengeHex32: "44".repeat(32),
      challengeBase64Url: Buffer.from("44".repeat(32), "hex").toString("base64url"),
      signer: C,
      action: `requote_invoice(${id})`,
      expiresAtLedger: 1,
    }),
    submitRequote: async (id) => ({ invoiceId: id, txHash: TX_HASH, tx, paySymbol: "XLM", previousPayAmountStroops: "50000000", quotedPayAmountStroops: "54000000", quotedFxRateE7: "108000000", authorizedBy: "creator-passkey" as const }),
    submitCancel: async (id) => ({ invoiceId: id, txHash: TX_HASH, tx, refundedStroops: "50000000", payer: G, status: "Refunded" as const, authorizedBy: "creator-passkey" as const }),
    depositBox: async () => ({}) as never,
    fundFromBox: async () => ({}) as never,
    refundBox: async () => ({}) as never,
    reconcile: async (id) => ({
      invoiceId: id,
      muxedAddress: "WAAA",
      payer: G,
      txRef: "cd".repeat(32),
      txHash: TX_HASH,
      tx,
      fundedStroops: "50000000",
      fundingMethod: "DirectReconcile",
      lockedRate: "1",
    }),
    milestonePrepare: async (_id, _idx, action) => ({ requestId: "r", challengeHex32: "00".repeat(32), signer: C, action, expiresAtLedger: 1 }),
    studioDeliver: async () => null,
    escrowId: () => C,
    demoPriceTag: async () => ({}) as never,
    booksPage: async () => ({ entries: [], next: null }),
    studioArbitrate: async () => ({ txHash: TX_HASH, tx }),
    claimMilestone: async () => ({ txHash: TX_HASH, tx, receipt: { milestone_index: 0 } }),
    openOffer: async () => ({ opened: null }),
    settleLapsedDispute: async () => ({ txHash: TX_HASH, tx, receipt: { milestone_index: 0 } }) as never,
    selfTest: async () => ({ pass: true, passed: 5, total: 5, elapsedMs: 1, xlmSpent: "0", checks: [] }),
    receipt: async () => ({}) as never,
    stats: async () => ({}) as never,
    audit: async () => ({ ok: true, ledger: 1, escrow: C, invoices: [], tokens: [], checks: 0 }),
    statsCheck: async () => ({}) as never,
    refundUnallocated: async () => ({}) as never,
    anchorInfo: async () => ({}) as never,
    anchorChallenge: async () => ({}) as never,
    anchorToken: async () => ({}) as never,
    anchorTransaction: async () => ({ id: "1", kind: "withdrawal", status: "completed" }),
    anchorCashoutPrepare: async () => ({}) as never,
    anchorCashoutSubmit: async () => ({ txHash: TX_HASH, tx }),
    anchorInteractive: async () => ({}) as never,
    cctpConfig: async () => ({}) as never,
    cctpAttestation: async () => ({}) as never,
    cctpReceive: async () => ({}) as never,
  };
  return { ...base, ...overrides };
}

export async function listen(app: express.Express): Promise<{ server: Server; base: string; port: number }> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;
  return { server, base: `http://127.0.0.1:${port}`, port };
}

export const postJson = (base: string, path: string, body?: unknown) =>
  fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** Raw GET with full control over the Host and forwarding headers (fetch forbids setting Host). */
export function rawGet(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}
