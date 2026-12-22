import type {
  CanonicalReceipt,
  HeartbeatRun,
  Deployment,
  EscrowStatsJson,
  FxHealthJson,
  FxQuoteJson,
  InvoiceJson,
  MilestoneReceiptJson,
  WebAuthnSigDataJson,
} from "@waybill/sdk/browser";
import { errorMessage } from "@waybill/sdk/browser";

export interface TxInfo {
  txHash: string;
  ledger: number;
  explorerUrl: string;
  cpuInstructions: number;
  checkAuthCpuInstructions: number;
  feeBumped: boolean;
  feeSource: string;
  feeSponsoredStroops: number | null;
  userFeeStroops: 0;
}

export interface InvoiceView extends InvoiceJson {
  muxedAddress: string;
}

export interface AppState {
  network: "testnet";
  ledger: { sequence: number; protocolVersion: number };
  fx: FxHealthJson;
  stats: EscrowStatsJson;
  invoices: InvoiceView[];
  sponsor: { publicKey: string; xlmBalance: string | null; active: boolean };
  demoPayer: { account: string | null; xlmBalanceStroops: string | null };
  externalWallet?: { account: string | null };
  deployment: Pick<
    Deployment,
    "deployedAt" | "deployer" | "contracts" | "references" | "accounts" | "proofs" | "setupTransactions" | "config" | "passkeyPreview" | "invoices" | "rpIdPinning" | "ttl"
  >;
  fetchedAt: string;
}

export interface SelfTestResult {
  pass: boolean;
  passed: number;
  total: number;
  elapsedMs: number;
  xlmSpent: string;
  checks: { id: string; name: string; pass: boolean; value: string; ms: number }[];
}

export interface InvoiceDetail {
  invoice: InvoiceView;
  receipts: MilestoneReceiptJson[];
  liveQuote: FxQuoteJson | null;
  liveQuoteError: string | null;
  txs: { funding: string | null; releases: Record<string, string> };
}

export interface PrepareInfo {
  requestId: string;
  challengeHex32: string;
  signer: string;
  action: string;
  expiresAtLedger: number;
  amountStroops?: string;
}

export interface ReconcileResult {
  mode: "simulate-external" | "already-sent";
  invoiceId: number;
  muxedAddress: string;
  payer: string;
  transfer: { txHash: string; explorerUrl: string; amountStroops: string; memo: null } | null;
  txHash: string;
  tx: TxInfo;
  fundedStroops: string;
  fundingMethod: string;
  lockedRate: string;
}

export interface ReceiptInfo {
  invoiceId: number;
  algorithm: "SHA-256";
  version: string;
  receipt: CanonicalReceipt;
  canonicalJson: string;
  sha256: string;
  txs: { funding: string | null; releases: Record<string, string> };
  generatedAt: string;
}

export interface StatsSnapshot {
  version: string;
  network: string;
  ledger: { sequence: number; protocolVersion: number };
  contracts: { escrow: string; accountFactory: string; fxGuard: string };
  passkeyAccounts: number;
  invoices: {
    total: number;
    funded: number;
    completed: number;
    refunded: number;
    milestonesReleased: number;
    directReconciliations: number;
    nextInvoiceId: string;
    byStatus: Record<string, number>;
  };
  totalSettledUsdE7: string;
  escrowBalance: { asset: string; token: string; trackedStroops: string; heldStroops: string; unallocatedStroops: string; strandedStroops: string; invariantHolds: boolean }[];
  strandedStroops: string;
  ttl: { entries: number; minLiveUntilLedger: number; ledgersRemaining: number; estimatedExpiry: string; status: string };
  reflector: { eurc_usd_e7: string; usdc_usd_e7: string; xlm_usd_e7: string; oldest_timestamp: string; usdc_depeg_healthy: boolean; stale: boolean; fingerprint: string };
}

export type StatsRun = HeartbeatRun & { fingerprintValid: boolean };

export interface StatsInfo {
  algorithm: "SHA-256";
  snapshot: StatsSnapshot;
  sha256: string;
  heartbeat: { file: string; recorded: number; session: number; validFingerprints: number; passing: number; runs: StatsRun[] };
  generatedAt: string;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(message);
  }
}

/** Delays before retrying a GET that failed upstream (public Testnet RPC can briefly answer "preflight queue full"). */
const GET_RETRY_MS = [800, 2000];

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  let res: Response;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(path, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    // Reads are idempotent, so a transient upstream failure is retried; writes never are.
    if (method !== "GET" || res.status !== 502 || attempt >= GET_RETRY_MS.length) break;
    await new Promise((r) => setTimeout(r, GET_RETRY_MS[attempt]));
  }
  const json = (await res.json().catch(() => ({}))) as { error?: unknown; code?: string; issues?: { path: string; message: string }[] };
  if (!res.ok) {
    const detail = json.issues?.map((i) => `${i.path}: ${i.message}`).join("; ");
    const message = json.error === undefined ? `HTTP ${res.status}` : errorMessage(json.error);
    throw new ApiError(detail ? `${message}: ${detail}` : message, res.status, json.code ?? null);
  }
  return json as T;
}

/**
 * Maps `fn` over `items` with at most `limit` calls in flight. Batch invoice
 * reads use it so they do not overflow the public Testnet RPC preflight queue.
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** In-flight limit for batch invoice reads. */
export const INVOICE_READ_CONCURRENCY = 4;

export const api = {
  state: () => call<AppState>("GET", "/api/state"),
  quote: (currency: string, amount: string, pay: string) =>
    call<FxQuoteJson & { cpuInstructions: number }>(
      "GET",
      `/api/quote?currency=${encodeURIComponent(currency)}&amount=${encodeURIComponent(amount)}&pay=${encodeURIComponent(pay)}`,
    ),
  selfTest: () => call<SelfTestResult>("POST", "/api/self-test"),
  invoice: (id: number | string) => call<InvoiceDetail>("GET", `/api/invoices/${id}`),
  deployPasskey: (body: { credentialIdHex: string; publicKeyHex65: string; fundTestXlm: boolean; rpId?: string }) =>
    call<{
      accountAddress: string;
      alreadyExisted: boolean;
      rpIdHashHex: string | null;
      tx: TxInfo | null;
      txHash: string | null;
      feeSponsoredStroops: number | null;
      fundingTxHash: string | null;
      fundedXlm: string | null;
    }>("POST", "/api/passkey/deploy", body),
  verifyPasskey: (body: { accountAddress: string; challengeHex32: string } & WebAuthnSigDataJson) =>
    call<{ verified: boolean; cpuInstructions: number; method: string; contractId: string }>("POST", "/api/passkey/verify", body),
  createInvoice: (body: unknown) =>
    call<{ invoiceId: number; muxedAddress: string; txHash: string; tx: TxInfo; quote: FxQuoteJson }>("POST", "/api/invoices/create", body),
  fundDemo: (id: number) =>
    call<{ txHash: string; tx: TxInfo; muxedAddress: string; fundedStroops: string; lockedRate: string; topUpTxHash: string | null }>(
      "POST",
      `/api/invoices/${id}/fund-demo`,
    ),
  fundPrepare: (id: number, payer: string) => call<PrepareInfo>("POST", `/api/invoices/${id}/fund/prepare`, { payer }),
  fundSubmit: (id: number, body: { requestId: string } & WebAuthnSigDataJson) =>
    call<{ txHash: string; tx: TxInfo; result: InvoiceJson }>("POST", `/api/invoices/${id}/fund/submit`, body),
  releasePrepare: (id: number, milestoneIndex: number) =>
    call<PrepareInfo>("POST", `/api/invoices/${id}/release/prepare`, { milestoneIndex }),
  releaseSubmit: (id: number, body: { requestId: string } & WebAuthnSigDataJson) =>
    call<{ txHash: string; tx: TxInfo; result: MilestoneReceiptJson }>("POST", `/api/invoices/${id}/release/submit`, body),
  releaseDemo: (id: number, milestoneIndex: number) =>
    call<{ txHash: string; tx: TxInfo; receipt: MilestoneReceiptJson }>("POST", `/api/invoices/${id}/release`, { milestoneIndex, mode: "demo" }),
  refund: (id: number, execute: boolean) =>
    call<{ simulated: { ok: boolean; result: string }; executed: { txHash: string; tx: TxInfo; refundedStroops: string } | null }>(
      "POST",
      `/api/invoices/${id}/refund`,
      { execute },
    ),
  receipt: (id: number | string) => call<ReceiptInfo>("GET", `/api/invoices/${id}/receipt`),
  stats: () => call<StatsInfo>("GET", "/api/stats"),
  statsCheck: () => call<HeartbeatRun>("POST", "/api/stats/check"),
  reconcile: (id: number, mode: ReconcileResult["mode"], payer?: string) =>
    call<ReconcileResult>("POST", `/api/invoices/${id}/reconcile`, payer ? { mode, payer } : { mode }),
  webhookEvents: () => call<WebhookEventsInfo>("GET", "/api/webhooks/events"),
  webhookTest: () => call<{ event: WebhookEvent; header: string; keyFingerprint: string }>("POST", "/api/webhooks/test", {}),
  webhookVerify: (payloadJson: string, signatureHeader: string) =>
    call<{ valid: boolean; algorithm: string; header: string; keyFingerprint: string }>("POST", "/api/webhooks/verify", { payloadJson, signatureHeader }),
};

export interface WebhookEvent {
  id: string;
  eventType: string;
  timestamp: string;
  invoiceId: number;
  summary: string;
  payloadJson: string;
  signatureHeader: string;
}

export interface WebhookEventsInfo {
  algorithm: string;
  header: string;
  keySource: "env" | "ephemeral";
  keyFingerprint: string;
  eventTypes: string[];
  maxEvents: number;
  count: number;
  events: WebhookEvent[];
}

/** Public Telegram bot (read-only, spends 0 XLM). */
export const TELEGRAM_BOT_URL = "https://t.me/waybill_pay_bot";

/** Offline refund exit page served by the API (`?download=1` saves it as a file). */
export const RECOVERY_URL = "/recovery";
export const RECOVERY_DOWNLOAD_URL = "/recovery?download=1";

export const explorerTx = (h: string): string => `https://stellar.expert/explorer/testnet/tx/${h}`;
export const explorerContract = (id: string): string => `https://stellar.expert/explorer/testnet/contract/${id}`;
export const explorerAccount = (id: string): string =>
  id.startsWith("C") ? explorerContract(id) : `https://stellar.expert/explorer/testnet/account/${id}`;
