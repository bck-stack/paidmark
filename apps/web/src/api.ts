import type {
  AuditReport,
  CanonicalReceipt,
  HeartbeatRun,
  Deployment,
  EscrowStatsJson,
  FxHealthJson,
  FxQuoteJson,
  InvoiceJson,
  MilestoneReceiptJson,
  ParcelSlip,
  PaySymbol,
  ReflectorSnapshot,
  SellerCheck,
  Sep24Transaction,
  WebAuthnSigDataJson,
} from "@paidmark/sdk/browser";
import type { IncomeOpening } from "@paidmark/sdk/income";
import { PAY_SYMBOLS, errorMessage, payProblem } from "@paidmark/sdk/browser";
import { visitorPass } from "./clientLink";

export type { AuditReport };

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
  /** Testnet EURC the demo can still hand to visitors, in stroops. */
  demoEurcStroops: string;
  /** Fee sponsor, escrow arbiter and recovery guardian: three distinct keys when `roleSeparation` is true. */
  roles?: { roleSeparation: boolean; feeSponsor: string; escrowArbiter: string; recoveryGuardian: string; relayerChannel: string };
  demoPayer: { account: string | null; xlmBalanceStroops: string | null };
  externalWallet?: { account: string | null };
  /** The demo studio: recipients of an invoice created without splits. */
  demoStudio: { contractor: string; taxVault: string; studioOps: string };
  /** Creator of invoices made through this API; only those can be cancelled from the UI. */
  apiCreator?: string;
  deployment: Pick<
    Deployment,
    | "deployedAt"
    | "deployer"
    | "contracts"
    | "references"
    | "accounts"
    | "proofs"
    | "setupTransactions"
    | "config"
    | "passkeyPreview"
    | "invoices"
    | "rpIdPinning"
    | "ttl"
    | "roleSeparation"
    | "usdcShowcase"
    | "guardianRecovery"
    | "unallocatedRefund"
    | "requote"
    | "anchor"
    | "cctp"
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

/** A paid invoice as the books need it. */
export type BookEntry = Pick<InvoiceDetail, "invoice" | "receipts" | "txs">;

export interface InvoiceDetail {
  invoice: InvoiceView;
  receipts: MilestoneReceiptJson[];
  liveQuote: FxQuoteJson | null;
  liveQuoteError: string | null;
  /** Today's price in each token an unpaid invoice accepts and that can be paid right now. */
  liveQuotes?: Record<string, FxQuoteJson>;
  txs: { funding: string | null; releases: Record<string, string> };
  /** Contractor protection per milestone; null or missing on an escrow without a review window. */
  milestoneReview?: MilestoneReview[] | null;
  /** Shares the escrow keeps because their recipients could not be paid. */
  heldShares?: HeldShare[];
}

/** A payment signed before the money is there; `none` when this account signed none. */
export interface AutopayState {
  status: "none" | "waiting" | "paid" | "failed" | "expired" | "closed";
  amountStroops?: string;
  balanceStroops?: string | null;
  txHash?: string | null;
  error?: string | null;
}

export interface HeldShare {
  recipient: string;
  amount: string;
}

/** `get_milestone_review` entry. Unix seconds; `delivered_at === "0"` means not delivered. */
export interface MilestoneReview {
  milestone_index: number;
  released: boolean;
  delivered_at: string;
  review_ends_at: string;
  disputed: boolean;
  /** Dispute time; "0" when not disputed. */
  disputed_at?: string;
  /** `disputed_at + decision_secs`: from then on anyone may apply the split the invoice names. "0" when not disputed. */
  dispute_timeout_at?: string;
  /** SHA-256 the contractor signed with the delivery; null before one. */
  file_hash?: string | null;
  /** SHA-256 of the key a locked delivery opens with, the root over its pieces, and the key once it is on the ledger. */
  key_hash?: string | null;
  pieces_root?: string | null;
  file_key?: string | null;
  /** The decision that set the money aside for a locked file; "0" while there is none. */
  award_bps?: number | null;
  awarded_at?: string;
  opened_at?: string;
  /** Until when the key may come or, once the file is open, until when it can be checked. */
  award_ends_at?: string;
  /** SHA-256 of the secret with which the approving device confirms the opened file. */
  award_confirm?: string | null;
  /** The contractor's part, in basis points, that each side would accept (`offer_split`). */
  payer_offer?: number | null;
  contractor_offer?: number | null;
  /** Hashes of offers nobody can read yet (`seal_offer`). */
  payer_sealed?: string | null;
  contractor_sealed?: string | null;
}

export interface PrepareInfo {
  requestId: string;
  challengeHex32: string;
  signer: string;
  action: string;
  expiresAtLedger: number;
  amountStroops?: string;
  /** Present for a classic `G...` signer: what its wallet extension signs. */
  authPreimageXdr?: string;
}

/** A prepared request with its signature: a passkey assertion or a wallet signature. */
export type SignedRequest = { requestId: string } & (WebAuthnSigDataJson | { walletSignatureBase64: string });

/** Passkey seller challenge (`prepare-create`, `prepare-cancel`, `prepare-requote`). */
export interface SellerPrepareInfo extends PrepareInfo {
  prepareId: string;
  challengeBase64Url: string;
}

export interface CancelResult {
  invoiceId: number;
  txHash: string;
  tx: TxInfo;
  refundedStroops: string;
  payer: string | null;
  status: "Refunded";
  authorizedBy?: "creator-passkey" | "relayer-cancel-code";
}

export interface RequoteResult {
  invoiceId: number;
  txHash: string;
  tx: TxInfo;
  paySymbol: string;
  previousPayAmountStroops: string;
  quotedPayAmountStroops: string;
  quotedFxRateE7: string;
  authorizedBy: "creator-passkey" | "relayer-cancel-code";
}

/** A plain transfer locked into the escrow, from a deposit box or (arbiter path) the shared W... address. */
export interface LockedDeposit {
  invoiceId: number;
  payer: string;
  txHash: string;
  tx: TxInfo;
  fundedStroops: string;
  fundingMethod: string;
  lockedRate: string;
  /** The demo wallet's own transfer, when it paid. */
  transfer?: { txHash: string; explorerUrl: string; amountStroops: string; memo: null } | null;
  /** Early payment discount, back to the payer in the same transaction. */
  discountStroops?: string;
  /** What came in above the amount due, already sent back to the payer. */
  returned?: { txHash: string; amountStroops: string } | null;
}

export interface DepositBoxInfo extends DepositBoxToken {
  invoiceId: number;
  payer: string;
  address: string;
  /** Each token the address takes for this invoice; the fields next to this list belong to the one that counts now. */
  tokens: DepositBoxToken[];
}

export interface DepositBoxToken {
  paySymbol: string;
  balanceStroops: string;
  dueStroops: string | null;
  fundable: boolean;
  refundable: boolean;
}

export type FundFromBoxInput = { mode: "demo-wallet"; tooMuch?: boolean; pay?: string } | { mode: "already-sent"; payer: string };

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
  reflector: ReflectorSnapshot & { fingerprint: string };
}

export type StatsRun = HeartbeatRun & { fingerprintValid: boolean };

export interface StatsInfo {
  prices: FxHealthJson;
  algorithm: "SHA-256";
  snapshot: StatsSnapshot;
  sha256: string;
  heartbeat: { file: string; recorded: number; session: number; validFingerprints: number; passing: number; runs: StatsRun[] };
  generatedAt: string;
}

/** On-chain signer of a passkey account (`GET /api/passkey/:accountId`). */
export interface PasskeyAccountInfo {
  accountId: string;
  credentialIdHex: string;
  publicKeyHex: string;
  rpIdHashHex: string | null;
  guardian: string | null;
  guardianIsApiGuardian: boolean;
  /** Waiting time before a key proposed by the guardian takes over. */
  recoveryDelaySecs: number;
  /** The device has to check a face, a finger or a PIN for every signature. */
  requireVerification: boolean;
  /** A key the guardian proposed. It takes over at `readyAt` (Unix seconds) unless the current key stops it. */
  recovery: { credentialIdHex: string; publicKeyHex: string; readyAt: number } | null;
  authCount: number;
  rotationCount: number;
  createdLedger: number;
}

/** `propose_recovery` by the CAP-71 guardian: the new key takes over after the waiting time. */
export interface RecoverPasskeyResult {
  accountId: string;
  newCredentialId: string;
  newPublicKey: string;
  oldCredentialId: string;
  guardian: string;
  /** Unix seconds. */
  readyAt: number;
  waitSecs: number;
  txHash: string;
  tx: TxInfo;
}

export interface FinishRecoveryResult {
  accountId: string;
  newCredentialId: string;
  rotationCount: number;
  txHash: string;
  tx: TxInfo;
}

/** Where an invoice's events go. The signing secret is shown once, to the creator. */
export interface IssuedWebhook {
  endpoint: string;
  signingSecret: string;
}

export interface NotifiedEvent {
  id: string;
  type: string;
  ledger: number;
  txHash: string | null;
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
  stopped: boolean;
}

export interface Notifications {
  delivery: { invoiceId: number; endpoint: string; demo: boolean; closed: boolean; events: NotifiedEvent[] } | null;
  studio: { online: boolean; backAt: string | null; turnedAway: number; received: number; repeats: number; started: boolean; delivered: number[] } | null;
  /** Telegram link that follows this invoice; null without a bot. */
  follow: string | null;
}

/** Who makes an offer to split a milestone. */
export type SplitSide = "client" | "studio";

/** `webhookUrl` of the studio whose server is part of the demo. */
export const DEMO_STUDIO = "demo-studio";

/** Settlement assets a fresh demo invoice can use. */
export type PayAsset = PaySymbol;

/** Choices for an invoice in `currency`: EURC settles euro invoices only. */
export const payOptions = (currency: "EUR" | "USD"): { value: PayAsset; label: string }[] =>
  PAY_SYMBOLS.filter((pay) => payProblem(currency, pay) === null).map((pay) => ({ value: pay, label: pay }));

/**
 * Demo-invoice shape used by the 1-click "fresh live demo invoice" flows,
 * 50/50 milestones. USDC (the default rail) bills 5 EUR, well under the
 * demo payer's 25 USDC SDEX top-up cap; EURC bills 2 EUR, because its test
 * stock comes from a faucet; XLM bills 25 EUR.
 */
export function freshDemoInvoice(pay: PayAsset = "USDC") {
  return {
    reference: { USDC: "EU Brand Retainer (live USDC demo)", EURC: "EU Brand Retainer (live EURC demo)", XLM: "Website Rebuild Phase 2 (live demo)" }[pay],
    currency: "EUR",
    amount: { USDC: "5", EURC: "2", XLM: "25" }[pay],
    pay,
    slippageBps: 150,
    expiryDays: 30,
    milestones: [
      { label: "Delivery", bps: 5000 },
      { label: "Sign-off", bps: 5000 },
    ],
    webhookUrl: DEMO_STUDIO,
  } as const;
}

/**
 * Creates a fresh demo invoice in `pay` and funds it from the
 * demo payer passkey (the API buys missing Testnet USDC on the SDEX); returns its id.
 */
export async function openFreshDemoInvoice(pay: PayAsset = "USDC"): Promise<number> {
  const c = await api.createInvoice(freshDemoInvoice(pay));
  await api.fundDemo(c.invoiceId);
  return c.invoiceId;
}

/**
 * "Be the Client": a 2 EUR Draft invoice bound to the visitor's own passkey
 * account, so funding and every release are signed by the key in this
 * browser. 50/50 milestones, default (USDC-capable) splits.
 */
export function ownPasskeyInvoice(pay: PayAsset, payer: string) {
  return {
    reference: "Logo design",
    currency: "EUR",
    amount: "2",
    pay,
    slippageBps: 150,
    expiryDays: 30,
    milestones: [
      { label: "Delivery", bps: 5000 },
      { label: "Sign-off", bps: 5000 },
    ],
    payer,
    webhookUrl: DEMO_STUDIO,
  } as const;
}

/** True while the demo holds enough Testnet EURC to pay a visitor's 2 EUR invoice. */
export const demoPaysEurc = (state: AppState | null): boolean => BigInt(state?.demoEurcStroops ?? "0") >= 20_000_000n;

/**
 * The first screen's "pay it as your client": an unpaid 2 EUR invoice in USDC, or in EURC. A visitor without a
 * passkey gets an invoice that any payer can settle, so its checkout opens the account and pays at once.
 */
export async function openClientInvoice(payer: string | null, pay: PayAsset = "USDC"): Promise<number> {
  if (payer) return openOwnPasskeyInvoice(pay, payer);
  const { reference: _, payer: __, ...terms } = ownPasskeyInvoice(pay, "");
  return (await api.createInvoice({ ...terms, reference: "Logo design, final files" })).invoiceId;
}

/** Creates an unfunded {@link ownPasskeyInvoice} for `payer` and returns its id; the client pays it on `/?invoice=<id>`. */
export async function openOwnPasskeyInvoice(pay: PayAsset, payer: string): Promise<number> {
  const { invoiceId } = await api.createInvoice(ownPasskeyInvoice(pay, payer));
  // Test money for the invoice arrives while its page opens; `keepalive` outlives the navigation.
  void fetch(`/api/invoices/${invoiceId}/fund/warm`, { method: "POST", keepalive: true }).catch(() => undefined);
  return invoiceId;
}

/**
 * Largest invoice the Testnet demo sponsor pays for (`fund-demo`, the
 * simulated external wallet, top-ups of a visitor's passkey), in
 * `invoice_amount_e7` per on-chain currency symbol: 50 EUR, 55 USD. Above
 * it the API answers 400 `DemoAmountLimitExceeded`.
 */
export const DEMO_FUNDING_CAP_E7: Readonly<Record<string, bigint>> = { EUR: 500_000_000n, EURC: 500_000_000n, USDC: 550_000_000n };

export function withinDemoFundingCap(currencySymbol: string, amountE7: string): boolean {
  const cap = DEMO_FUNDING_CAP_E7[currencySymbol];
  return cap !== undefined && /^\d+$/.test(amountE7) && BigInt(amountE7) <= cap;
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

/** What an account can count towards its income proof. */
export interface IncomeAccount {
  account: string;
  owner: string | null;
  countable: { invoiceId: number; reference: string; usdE7: string; paidAt: number }[];
}

export interface IncomeStatement {
  id: number;
  minUsdE7: string;
  since: number;
  /** At least this many different accounts paid. */
  minPayers: number;
  purposeHex: string;
  provedAt: number;
  contractId: string;
}

export interface IncomeProof {
  minUsdE7: string;
  since: number;
  minPayers: number;
  purposeHex: string;
  nullifier: string;
  root: string;
  proof: { a: string; b: string; c: string };
}

/** What `deliver` puts on the ledger: the hash of the file or of its slip and, for a locked one, of its key and pieces. */
export interface DeliveryHashes {
  fileHash: string;
  keyHash?: string;
  piecesRoot?: string;
}

/** `spoiled`: from the demo's dishonest studio, whose file is broken. */
export type ReadyKind = "sound" | "spoiled";

/** A paid and delivered invoice, lent to this browser. The ticket proves it to the server. */
export interface ReadyInvoice {
  invoiceId: number;
  account: string;
  ticket: string;
}

/** Delays before retrying a GET that failed upstream (public Testnet RPC can briefly answer "preflight queue full"). */
const GET_RETRY_MS = [800, 2000];

/** The proxy in front of the API answered for it, as during a restart: the API itself always answers in JSON. */
const fromGateway = (res: Response) => [502, 503, 504].includes(res.status) && !(res.headers.get("content-type") ?? "").includes("json");

/** The body of an answer, or the error it stands for. */
async function answerOf<T>(res: Response): Promise<T> {
  if (fromGateway(res)) throw new ApiError("The server gave no answer, it may be restarting. Wait a few seconds and try again.", res.status, "NoAnswer");
  const json = (await res.json().catch(() => ({}))) as { error?: unknown; code?: string; issues?: { path: string; message: string }[] };
  if (!res.ok) {
    const detail = json.issues?.map((i) => `${i.path}: ${i.message}`).join("; ");
    const message = json.error === undefined ? `HTTP ${res.status}` : errorMessage(json.error);
    throw new ApiError(detail ? `${message}: ${detail}` : message, res.status, json.code ?? null);
  }
  return json as T;
}

const clientHeaders = async (id: number): Promise<Record<string, string>> => {
  const pass = await visitorPass(id);
  return pass ? { "x-paidmark-link": pass } : {};
};

/** What the server shows of one delivery; `locked` when this browser does not hold the client's link. */
export type ParcelView =
  | { milestone: number; locked: true }
  | {
      milestone: number;
      locked: false;
      slip: ParcelSlip;
      preview: string | null;
      samples: OpenSamples | null;
      /** The server compared the samples with the file; null when it could not. */
      compared: boolean | null;
      checkedAt: string;
      /** The sealed file was deleted some time after the payment. */
      gone: boolean;
    };

/** Samples this client has chosen. Each comes sealed with its keys; the page opens it and compares it with the ledger. */
export interface OpenSamples {
  opened: { n: number; sealed: string; keys: string[] }[];
  /** Chosen, and waiting for the studio's device, which alone has the keys. */
  waiting: number[];
  left: number;
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  let res: Response;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(path, {
      method,
      headers: { ...headers, ...(body !== undefined && { "content-type": "application/json" }) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    // Reads are idempotent, so a transient upstream failure is retried; writes never are.
    if (method !== "GET" || !(res.status === 502 || fromGateway(res)) || attempt >= GET_RETRY_MS.length) break;
    await new Promise((r) => setTimeout(r, GET_RETRY_MS[attempt]));
  }
  return answerOf<T>(res);
}

/**
 * Per-invoice cancel codes (`POST /api/invoices/create` returns one, and
 * `POST /api/invoices/:id/cancel` requires it). Kept in this browser only,
 * keyed by invoice id, so only whoever created an invoice here sees its
 * cancel button.
 */
const CANCEL_CODES_KEY = "paidmark.cancelCodes";
const CANCEL_CODE_RE = /^[0-9a-f]{32}$/;

function readCancelCodes(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(CANCEL_CODES_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Normalizes a pasted code; null unless it is 32 hex characters. */
export function normalizeCancelCode(code: string): string | null {
  const c = code.trim().toLowerCase();
  return CANCEL_CODE_RE.test(c) ? c : null;
}

export function saveCancelCode(invoiceId: number | string, code: string): boolean {
  const c = normalizeCancelCode(code);
  if (!c) return false;
  try {
    window.localStorage.setItem(CANCEL_CODES_KEY, JSON.stringify({ ...readCancelCodes(), [String(invoiceId)]: c }));
    return true;
  } catch {
    return false;
  }
}

export function getCancelCode(invoiceId: number | string): string | null {
  const c = readCancelCodes()[String(invoiceId)];
  return typeof c === "string" && CANCEL_CODE_RE.test(c) ? c : null;
}

export const api = {
  state: () => call<AppState>("GET", "/api/state"),
  quote: (currency: string, amount: string, pay: string) =>
    call<FxQuoteJson & { cpuInstructions: number }>(
      "GET",
      `/api/quote?currency=${encodeURIComponent(currency)}&amount=${encodeURIComponent(amount)}&pay=${encodeURIComponent(pay)}`,
    ),
  selfTest: () => call<SelfTestResult>("POST", "/api/self-test"),
  invoice: (id: number | string) => call<InvoiceDetail>("GET", `/api/invoices/${id}`),
  books: async () => {
    const all: BookEntry[] = [];
    let after = 0;
    for (;;) {
      const page = await call<{ entries: BookEntry[]; next: number | null }>("GET", `/api/books?after=${after}&limit=200`);
      all.push(...page.entries);
      if (page.next === null) return all;
      after = page.next;
    }
  },
  deployPasskey: (body: { credentialIdHex: string; publicKeyHex65: string; fundTestXlm: boolean; payInvoiceId?: number; payWith?: string; rpId?: string; enableGuardian?: boolean; guardian?: string; recoveryDelaySecs?: number; requireVerification?: boolean }) =>
    call<{
      accountAddress: string;
      alreadyExisted: boolean;
      rpIdHashHex: string | null;
      guardian: string | null;
      guardianIsApiGuardian: boolean;
      recoveryCode: string | null;
      tx: TxInfo | null;
      txHash: string | null;
      feeSponsoredStroops: number | null;
      fundingTxHash: string | null;
      fundedXlm: string | null;
    }>("POST", "/api/passkey/deploy", body),
  passkeyInfo: (accountId: string) => call<PasskeyAccountInfo>("GET", `/api/passkey/${encodeURIComponent(accountId)}`),
  /** Paidmark's helper names a new key for the account; it takes over after the account's waiting time. */
  recoverPasskey: (body: { accountId: string; newCredentialId: string; newPublicKey: string; newRpId?: string; recoveryCode: string }) =>
    call<RecoverPasskeyResult>("POST", "/api/passkey/recover", body),
  finishRecovery: (accountId: string) => call<FinishRecoveryResult>("POST", "/api/passkey/recover/finish", { accountId }),
  /** The key in use refuses the proposed one. */
  cancelRecoveryPrepare: (accountId: string) => call<PrepareInfo>("POST", "/api/passkey/recover/cancel/prepare", { accountId }),
  cancelRecoverySubmit: (body: SignedRequest) => call<{ txHash: string; tx: TxInfo }>("POST", "/api/passkey/recover/cancel/submit", body),
  verifyPasskey: (body: { accountAddress: string; challengeHex32: string } & WebAuthnSigDataJson) =>
    call<{ verified: boolean; cpuInstructions: number; method: string; contractId: string }>("POST", "/api/passkey/verify", body),
  createInvoice: async (body: unknown) => {
    const r = await call<{ invoiceId: number; muxedAddress: string; txHash: string; tx: TxInfo; quote: FxQuoteJson; cancelCode?: string; webhook?: IssuedWebhook | null }>(
      "POST",
      "/api/invoices/create",
      body,
    );
    // The API returns the per-invoice cancel code only here, so keep it in this browser.
    if (r.cancelCode) saveCancelCode(r.invoiceId, r.cancelCode);
    return r;
  },
  notifications: (id: number) => call<Notifications>("GET", `/api/invoices/${id}/notifications`),
  notificationsRetry: (id: number) => call<Notifications>("POST", `/api/invoices/${id}/notifications/retry`),
  studioSwitch: (id: number, online: boolean) => call<Notifications>("POST", `/api/invoices/${id}/studio`, { online }),
  audit: () => call<AuditReport>("GET", "/api/audit"),
  fundDemo: (id: number, pay?: string) =>
    call<{ txHash: string; tx: TxInfo; muxedAddress: string; fundedStroops: string; lockedRate: string; topUpTxHash: string | null }>(
      "POST",
      `/api/invoices/${id}/fund-demo`,
      { pay },
    ),
  /** `pay` is the token the client chose; the invoice's first one when absent. */
  fundPrepare: (id: number, payer: string, pay?: string) => call<PrepareInfo>("POST", `/api/invoices/${id}/fund/prepare`, { payer, pay }),
  fundSubmit: (id: number, body: SignedRequest) =>
    call<{ txHash: string; tx: TxInfo; result: InvoiceJson }>("POST", `/api/invoices/${id}/fund/submit`, body),
  readyLend: (rpId: string, kind: ReadyKind = "sound") => call<{ ready: ReadyInvoice | null }>("POST", "/api/ready", { rpId, kind }),
  readyTake: (id: number, body: { ticket: string; credentialIdHex: string; publicKeyHex65: string }) =>
    call<{ account: string; txHash: string }>("POST", `/api/ready/${id}/take`, body),
  /** `confirmHash` goes with a locked file: the hash of the secret with which this device confirms it once it is open. */
  releasePrepare: (id: number, milestoneIndex: number, confirmHash?: string) =>
    call<PrepareInfo>("POST", `/api/invoices/${id}/release/prepare`, { milestoneIndex, confirmHash }),
  /** No `result` means that the money is set aside for a locked file, which opens now. */
  releaseSubmit: (id: number, body: SignedRequest) =>
    call<{ txHash: string; tx: TxInfo; result: MilestoneReceiptJson | null }>("POST", `/api/invoices/${id}/release/submit`, body),
  /** `confirmSecret` comes when only the studio has the key: this device settles once it has checked the file. */
  releaseDemo: (id: number, milestoneIndex: number) =>
    call<{ txHash: string; tx: TxInfo; receipt: MilestoneReceiptJson | null; returnedStroops?: string; confirmSecret?: string }>("POST", `/api/invoices/${id}/release`, { milestoneIndex, mode: "demo" }),
  /** Pays for an opened file, with the secret behind `confirmHash`. */
  settle: (id: number, milestoneIndex: number, secret: string) =>
    call<{ txHash: string; tx: TxInfo; receipt: MilestoneReceiptJson }>("POST", `/api/invoices/${id}/milestones/${milestoneIndex}/settle`, { secret }),
  /** One piece of the opened file that is not what the studio promised. The contract opens it itself and gives the money back. */
  badPiece: (id: number, milestoneIndex: number, bad: { piece: number; sealed: string; plainHash: string; path: string[] }) =>
    call<{ txHash: string; tx: TxInfo; returnedStroops: string }>("POST", `/api/invoices/${id}/milestones/${milestoneIndex}/bad-piece`, bad),
  /** The decision of an arbiter the invoice names, to be signed by that arbiter. */
  resolvePrepare: (id: number, milestoneIndex: number, payStudio: boolean) =>
    call<PrepareInfo>("POST", `/api/invoices/${id}/milestones/${milestoneIndex}/resolve/prepare`, { payStudio }),
  /** `fileHash` goes with `deliver`; the other two when the file is locked. */
  milestonePrepare: (id: number, milestoneIndex: number, action: "deliver" | "dispute", delivery?: DeliveryHashes) =>
    call<PrepareInfo>("POST", `/api/invoices/${id}/milestones/${milestoneIndex}/${action}/prepare`, delivery),
  /** Which split `side` would accept: the studio's part in basis points, or null to take an offer back. */
  offerPrepare: (id: number, milestoneIndex: number, side: SplitSide, studioBps: number | null) =>
    call<PrepareInfo>("POST", `/api/invoices/${id}/milestones/${milestoneIndex}/offer/prepare`, { side, studioBps }),
  /** An offer whose number stays hidden until the other side has sealed one too; null withdraws it. */
  sealPrepare: (id: number, milestoneIndex: number, side: SplitSide, seal: string | null) =>
    call<PrepareInfo>("POST", `/api/invoices/${id}/milestones/${milestoneIndex}/seal/prepare`, { side, seal }),
  /** Hands in the number behind a seal. `opened` is null until the other side's is here too; then one transaction opens both. */
  openOffer: (id: number, milestoneIndex: number, body: { side: SplitSide; studioBps: number; salt: string }) =>
    call<{ opened: { settled: boolean; txHash: string; tx: TxInfo } | null }>("POST", `/api/invoices/${id}/milestones/${milestoneIndex}/open-offers`, body),
  /** After the deadline of a dispute: the split the invoice names, without any signature. */
  settleDispute: (id: number) => call<{ txHash: string; tx: TxInfo; receipt: MilestoneReceiptJson | null }>("POST", `/api/invoices/${id}/settle-dispute`),
  studioDeliver: (id: number) => call<{ delivered: { milestoneIndex: number; txHash: string } | null }>("POST", `/api/invoices/${id}/studio/deliver`),
  studioArbitrate: (id: number, milestoneIndex: number, payStudio: boolean) =>
    call<{ txHash: string; tx: TxInfo }>("POST", `/api/invoices/${id}/studio/arbitrate`, { milestoneIndex, payStudio }),
  /** The sealed file of a delivery whose hash is on the ledger. */
  sendParcel: async (id: number, milestoneIndex: number, body: Uint8Array) => {
    const res = await fetch(`/api/invoices/${id}/milestones/${milestoneIndex}/parcel`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(body) });
    return answerOf<{ checkedAt: string }>(res);
  },
  parcels: async (id: number) => call<{ parcels: ParcelView[] }>("GET", `/api/invoices/${id}/parcels`, undefined, await clientHeaders(id)),
  openSample: async (id: number, milestoneIndex: number, sample: number) => call<OpenSamples>("POST", `/api/invoices/${id}/milestones/${milestoneIndex}/parcel/samples`, { sample }, await clientHeaders(id)),
  /** The answers of a studio's device that keeps the key of its file. */
  giveSampleKeys: (id: number, milestoneIndex: number, sample: number, keys: string[]) => call<{ taken: true }>("POST", `/api/invoices/${id}/milestones/${milestoneIndex}/parcel/sample-keys`, { sample, keys }),
  giveFileKey: (id: number, milestoneIndex: number, keyHex: string) => call<{ taken: true }>("POST", `/api/invoices/${id}/milestones/${milestoneIndex}/parcel/key`, { keyHex }),
  /** The sealed file, or the hashes of its pieces. */
  parcelPart: async (id: number, milestoneIndex: number, part: "sealed" | "leaves"): Promise<Uint8Array> => {
    const res = await fetch(`/api/invoices/${id}/milestones/${milestoneIndex}/parcel/${part}`, { headers: await clientHeaders(id) });
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : answerOf<never>(res);
  },
  /** The key of an approved file, a moment before the ledger shows it. */
  parcelKey: async (id: number, milestoneIndex: number) =>
    call<{ keyHex: string | null; waitsFor: "approval" | "studio" | null }>("GET", `/api/invoices/${id}/milestones/${milestoneIndex}/parcel/key`, undefined, await clientHeaders(id)),
  milestoneSubmit: (id: number, body: SignedRequest) =>
    call<{ action: string; txHash: string; tx: TxInfo; result: unknown }>("POST", `/api/invoices/${id}/milestones/submit`, body),
  claimMilestone: (id: number, milestoneIndex: number) =>
    call<{ txHash: string; tx: TxInfo; receipt: MilestoneReceiptJson | null }>("POST", `/api/invoices/${id}/milestones/${milestoneIndex}/claim`),
  refund: (id: number, execute: boolean) =>
    call<{ simulated: { ok: boolean; result: string }; executed: { txHash: string; tx: TxInfo; refundedStroops: string } | null }>(
      "POST",
      `/api/invoices/${id}/refund`,
      { execute },
    ),
  cancel: (id: number, cancelCode: string) =>
    call<CancelResult>("POST", `/api/invoices/${id}/cancel`, {
      cancelCode,
    }),
  /** Passkey seller identity: `create_invoice` challenge with the seller's own `C...` account as creator. */
  prepareCreate: (body: Record<string, unknown> & { creatorAccount: string }) => call<SellerPrepareInfo>("POST", "/api/invoices/prepare-create", body),
  submitCreate: (body: { prepareId: string; webhookUrl?: string } & WebAuthnSigDataJson) =>
    call<{ invoiceId: number; muxedAddress: string; creator: string; txHash: string; tx: TxInfo; quote: FxQuoteJson; webhook?: IssuedWebhook | null }>("POST", "/api/invoices/submit-create", body),
  /** `cancel_invoice` challenge for an invoice whose creator is a passkey account. */
  prepareCancel: (id: number) => call<SellerPrepareInfo>("POST", `/api/invoices/${id}/prepare-cancel`),
  submitCancel: (id: number, body: { prepareId: string } & WebAuthnSigDataJson) => call<CancelResult>("POST", `/api/invoices/${id}/submit-cancel`, body),
  /** `requote_invoice`: an unpaid invoice takes the live rate as its new reference quote. */
  requote: (id: number, cancelCode: string) => call<RequoteResult>("POST", `/api/invoices/${id}/requote`, { cancelCode }),
  prepareRequote: (id: number) => call<SellerPrepareInfo>("POST", `/api/invoices/${id}/prepare-requote`),
  submitRequote: (id: number, body: { prepareId: string } & WebAuthnSigDataJson) => call<RequoteResult>("POST", `/api/invoices/${id}/submit-requote`, body),
  receipt: (id: number | string) => call<ReceiptInfo>("GET", `/api/invoices/${id}/receipt`),
  stats: () => call<StatsInfo>("GET", "/api/stats"),
  incomeAccount: (account: string) => call<IncomeAccount>("GET", `/api/income/accounts/${account}`),
  incomeCount: (account: string, owner: string, invoices: number[]) => call<PrepareInfo>("POST", `/api/income/accounts/${account}/prepare`, { owner, invoices }),
  incomeSubmit: (signed: SignedRequest) => call<{ txHash: string }>("POST", "/api/income/submit", signed),
  incomeOpening: async (owner: string): Promise<IncomeOpening> => {
    const o = await call<{ root: string; index: number; siblings: string[]; start: string; payments: { usdE7: string; paidAt: string; payer: number }[] }>("GET", `/api/income/openings/${owner}`);
    return { root: BigInt(o.root), index: o.index, siblings: o.siblings.map(BigInt), start: BigInt(o.start), payments: o.payments.map((p) => ({ usdE7: BigInt(p.usdE7), paidAt: BigInt(p.paidAt), payer: p.payer })) };
  },
  /** How many incomes share the tree that a proof hides in. */
  incomeEarners: () => call<{ earners: number }>("GET", "/api/income").then((r) => r.earners),
  incomeProve: (p: IncomeProof) => call<IncomeStatement & { txHash: string }>("POST", "/api/income/statements", p),
  incomeCheck: (p: IncomeProof) => call<{ accepted: boolean; reason: string | null }>("POST", "/api/income/check", p),
  incomeStatement: (id: number) => call<IncomeStatement>("GET", `/api/income/statements/${id}`),
  statsCheck: () => call<HeartbeatRun>("POST", "/api/stats/check"),
  depositBox: (id: number, payer: string) => call<DepositBoxInfo>("GET", `/api/invoices/${id}/deposit-box?payer=${payer}`),
  fundFromBox: (id: number, input: FundFromBoxInput) => call<LockedDeposit>("POST", `/api/invoices/${id}/fund-from-box`, input),
  refundBox: (id: number, payer: string) =>
    call<{ refundedStroops: string; paySymbol: string; txHash: string; tx: TxInfo }>("POST", `/api/invoices/${id}/refund-box`, { payer }),
  sellerCheck: (account: string, domain: string | null, fresh = false) =>
    call<SellerCheck>("GET", `/api/seller-check?${new URLSearchParams({ account, ...(domain ? { domain } : {}), ...(fresh ? { fresh: "1" } : {}) })}`),
  autopayPrepare: (id: number, payer: string, pay?: string) =>
    call<{ requestId: string; challengeHex32: string; amountStroops: string; validUntilLedger: number }>("POST", `/api/invoices/${id}/autopay/prepare`, { payer, pay }),
  autopaySubmit: (id: number, body: { requestId: string } & WebAuthnSigDataJson) => call<AutopayState>("POST", `/api/invoices/${id}/autopay/submit`, body),
  autopay: (id: number, payer: string) => call<AutopayState>("GET", `/api/invoices/${id}/autopay?payer=${encodeURIComponent(payer)}`),
  claimHeldShare: (id: number, recipient: string) => call<{ paidStroops: string; txHash: string }>("POST", `/api/invoices/${id}/claim-held-share`, { recipient }),
  reconcile: (id: number, payer: string, pay?: string) => call<LockedDeposit>("POST", `/api/invoices/${id}/reconcile`, { payer, pay }),
  /** Arbiter refund of a verified W... deposit that no invoice holds, back to its sender. */
  refundUnallocated: (id: number, payer: string, pay?: string) =>
    call<{ refundedStroops: string; txRef: string; refKind: "transfer" | "excess"; txHash: string; tx: TxInfo; paySymbol: string }>("POST", `/api/invoices/${id}/refund-unallocated`, { payer, pay }),
  anchorInfo: () => call<AnchorInfo>("GET", "/api/anchor/info"),
  anchorChallenge: (account: string) => call<Sep45Challenge>("POST", "/api/anchor/sep45/challenge", { account }),
  anchorToken: (body: { account: string; authorizationEntries: string; validUntilLedger: number; challengeHex32: string } & WebAuthnSigDataJson) =>
    call<{ account: string; status: number; accepted: boolean; token: string | null; anchorError: string | null }>("POST", "/api/anchor/sep45/token", body),
  anchorTransaction: (token: string, id: string) => call<Sep24Transaction>("POST", "/api/anchor/sep24/transaction", { token, id }),
  anchorCashoutPrepare: (body: { token: string; id: string; account: string }) =>
    call<{ requestId: string; challengeHex32: string; amountStroops: string }>("POST", "/api/anchor/cashout/prepare", body),
  anchorCashoutSubmit: (body: { requestId: string } & WebAuthnSigDataJson) => call<{ txHash: string; tx: TxInfo }>("POST", "/api/anchor/cashout/submit", body),
  anchorInteractive: (body: { kind: "deposit" | "withdraw"; token: string; account: string; amount?: string }) =>
    call<{ kind: string; status: number; url: string | null; id: string | null; anchorError: string | null }>("POST", "/api/anchor/sep24/interactive", { ...body, assetCode: "USDC" }),
  cctpConfig: () => call<CctpConfig>("GET", "/api/cctp/config"),
  cctpAttestation: (domain: number, txHash: string) => call<CctpAttestation>("GET", `/api/cctp/attestation/${domain}/${encodeURIComponent(txHash)}`),
  cctpReceive: (message: string, attestation: string) =>
    call<{ forwardRecipient: string; amountStroops: string; txHash: string; tx: TxInfo }>("POST", "/api/cctp/receive", { message, attestation }),
  cctpReturnPrepare: (body: { account: string; destinationDomain: number; evmRecipient: string; amountStroops: string }) =>
    call<{ requestId: string; challengeHex32: string; step: "allow" | "send" }>("POST", "/api/cctp/return/prepare", body),
  cctpReturnSubmit: (body: { requestId: string } & WebAuthnSigDataJson) =>
    call<{ txHash: string; tx: TxInfo }>("POST", "/api/cctp/return/submit", body),
  webhookEvents: () => call<WebhookEventsInfo>("GET", "/api/webhooks/events"),
  webhookTest: () => call<{ event: WebhookEvent; header: string; keyFingerprint: string }>("POST", "/api/webhooks/test", {}),
  webhookVerify: (payloadJson: string, signatureHeader: string) =>
    call<{ valid: boolean; algorithm: string; header: string; keyFingerprint: string }>("POST", "/api/webhooks/verify", { payloadJson, signatureHeader }),
};

export interface AnchorInfo {
  domain: string;
  toml: { webAuthForContractsEndpoint: string | null; webAuthContractId: string | null; transferServerSep24: string | null; signingKey: string | null };
  sep24: { assetCode: string; deposit: { enabled: boolean; min_amount?: number; max_amount?: number } | null; withdraw: { enabled: boolean; min_amount?: number; max_amount?: number } | null } | null;
  sep24Error: string | null;
}

export interface Sep45Challenge {
  account: string;
  authorizationEntries: string;
  validUntilLedger: number;
  challengeHex32: string;
  challengeBase64Url: string;
  serverSignatureValid: boolean;
  webAuthContractId: string;
}

export interface CctpConfig {
  domain: number;
  tokenMessengerMinter: string;
  messageTransmitter: string;
  cctpForwarder: string;
  cctpForwarderBytes32: string;
  sourceDomains: { domain: number; name: string; fastFeeBps: number | null }[];
  live: { localDomain: number | null; messengerPaused: boolean | null; reachable: boolean; error: string | null };
  note: string;
}

export interface CctpAttestation {
  sourceDomain: number;
  txHash: string;
  status: number;
  messages: { status: string | null; message: string | null; attestation: string | null; forwardRecipient: string | null; readyToReceive: boolean; decoded: { body?: { amount?: string } | null } | null }[];
  error: string | null;
}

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
export const TELEGRAM_BOT_URL = "https://t.me/paidmark_bot";

/** Offline refund exit page served by the API (`?download=1` saves it as a file). */
export const RECOVERY_URL = "/recovery";
export const RECOVERY_DOWNLOAD_URL = "/recovery?download=1";

export const explorerTx = (h: string): string => `https://stellar.expert/explorer/testnet/tx/${h}`;
export const explorerContract = (id: string): string => `https://stellar.expert/explorer/testnet/contract/${id}`;
export const explorerAccount = (id: string): string =>
  id.startsWith("C") ? explorerContract(id) : `https://stellar.expert/explorer/testnet/account/${id}`;
