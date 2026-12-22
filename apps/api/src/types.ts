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
} from "@waybill/sdk";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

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

export interface HealthInfo {
  ok: true;
  protocolVersion: 30;
  network: "testnet";
  sponsorPublicKey: string;
  channelPublicKey: string;
  demoPayerAccount: string | null;
  /** Server-held Testnet G... account that plays an external wallet in the SEP-0007 demo. */
  externalWalletAccount: string | null;
  contracts: {
    fxGuard: string;
    accountFactory: string;
    escrow: string;
    passkeyAccountWasmHash: string;
    reflectorOracle: string;
    nativeXlmSac: string;
    usdcSac: string;
  };
}

export interface StateInfo {
  network: "testnet";
  ledger: { sequence: number; protocolVersion: number };
  fx: FxHealthJson;
  stats: EscrowStatsJson;
  invoices: InvoiceView[];
  sponsor: { publicKey: string; xlmBalance: string | null; active: boolean };
  demoPayer: { account: string | null; xlmBalanceStroops: string | null };
  externalWallet: { account: string | null };
  deployment: Pick<Deployment, "deployedAt" | "deployer" | "contracts" | "references" | "accounts" | "proofs" | "setupTransactions" | "config" | "passkeyPreview" | "invoices" | "rpIdPinning" | "ttl">;
  fetchedAt: string;
}

export interface QuoteInfo extends FxQuoteJson {
  currency: string;
  cpuInstructions: number;
}

export interface InvoiceDetail {
  invoice: InvoiceView;
  receipts: MilestoneReceiptJson[];
  liveQuote: FxQuoteJson | null;
  liveQuoteError: string | null;
  /** Known funding and release tx hashes (recorded proofs and txs relayed by this API). */
  txs: { funding: string | null; releases: Record<string, string> };
}

export interface CreateInvoiceInput {
  reference: string;
  currency: "EUR" | "USD";
  amount: string;
  pay: "XLM" | "USDC";
  slippageBps: number;
  expiryDays: number;
  milestones: { label: string; bps: number }[];
  splits?: { recipient: string; bps: number }[];
  payer?: string | null;
}

export interface PrepareInfo {
  requestId: string;
  challengeHex32: string;
  signer: string;
  action: string;
  expiresAtLedger: number;
  amountStroops?: string;
}

/**
 * `simulate-external`: the server-held external wallet sends a plain SAC
 * transfer of the live quote to the invoice's `W...` address (no memo), then
 * the deposit is reconciled. `already-sent`: only reconciles a transfer that
 * a real external wallet already made.
 */
export type ReconcileMode = "simulate-external" | "already-sent";

export interface ReconcileInput {
  mode: ReconcileMode;
  /** Payer to bind on an invoice without one (must be the server-held external wallet). */
  payer?: string;
}

export interface ReconcileResult {
  mode: ReconcileMode;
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

export interface SelfTestCheck {
  id: string;
  name: string;
  pass: boolean;
  value: string;
  ms: number;
}

export interface SelfTestResult {
  pass: boolean;
  passed: number;
  total: number;
  elapsedMs: number;
  xlmSpent: "0";
  checks: SelfTestCheck[];
}

/** Canonical receipt and its SHA-256 fingerprint (`GET /api/invoices/:id/receipt`). */
export interface ReceiptInfo {
  invoiceId: number;
  algorithm: "SHA-256";
  version: string;
  receipt: CanonicalReceipt;
  /** The exact bytes that were hashed (UTF-8). */
  canonicalJson: string;
  sha256: string;
  txs: { funding: string | null; releases: Record<string, string> };
  generatedAt: string;
}

/** Cumulative on-chain stats; `sha256` covers exactly this object's canonical JSON. */
export interface StatsSnapshot {
  version: string;
  network: "stellar-testnet";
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
  escrowBalance: {
    asset: string;
    token: string;
    trackedStroops: string;
    heldStroops: string;
    unallocatedStroops: string;
    strandedStroops: string;
    invariantHolds: boolean;
  }[];
  strandedStroops: string;
  ttl: {
    entries: number;
    minLiveUntilLedger: number;
    ledgersRemaining: number;
    estimatedExpiry: string;
    status: "OK" | "EXPIRING" | "EXPIRED" | "UNKNOWN";
  };
  reflector: {
    eurc_usd_e7: string;
    usdc_usd_e7: string;
    xlm_usd_e7: string;
    oldest_timestamp: string;
    usdc_depeg_healthy: boolean;
    stale: boolean;
    fingerprint: string;
  };
}

export interface StatsInfo {
  algorithm: "SHA-256";
  snapshot: StatsSnapshot;
  sha256: string;
  heartbeat: {
    file: string;
    recorded: number;
    session: number;
    validFingerprints: number;
    passing: number;
    runs: (HeartbeatRun & { fingerprintValid: boolean })[];
  };
  generatedAt: string;
}

export interface ApiService {
  health(): HealthInfo;
  state(): Promise<StateInfo>;
  quote(currency: "EUR" | "USD", amount: string, pay: "XLM" | "USDC"): Promise<QuoteInfo>;
  getInvoice(id: number): Promise<InvoiceDetail>;
  deployPasskey(input: { credentialIdHex: string; publicKeyHex65: string; fundTestXlm: boolean; rpId?: string }): Promise<{
    accountAddress: string;
    alreadyExisted: boolean;
    /** SHA-256 of the pinned RP ID, or null when the account accepts any origin. */
    rpIdHashHex: string | null;
    tx: TxInfo | null;
    txHash: string | null;
    feeSponsoredStroops: number | null;
    fundingTxHash: string | null;
    fundedXlm: string | null;
  }>;
  verifyPasskey(input: {
    accountAddress?: string;
    publicKeyHex65?: string;
    rpId?: string;
    challengeHex32: string;
  } & WebAuthnSigDataJson): Promise<{ verified: boolean; cpuInstructions: number; method: string; contractId: string }>;
  createInvoice(input: CreateInvoiceInput): Promise<{ invoiceId: number; muxedAddress: string; txHash: string; tx: TxInfo; quote: FxQuoteJson }>;
  fundDemo(id: number): Promise<{ txHash: string; tx: TxInfo; muxedAddress: string; fundedStroops: string; lockedRate: string; topUpTxHash: string | null }>;
  fundPrepare(id: number, payer: string): Promise<PrepareInfo>;
  releasePrepare(id: number, milestoneIndex: number): Promise<PrepareInfo>;
  submitPrepared(requestId: string, sig: WebAuthnSigDataJson): Promise<{ action: string; txHash: string; tx: TxInfo; result: unknown }>;
  releaseDemo(id: number, milestoneIndex: number): Promise<{ txHash: string; tx: TxInfo; receipt: unknown }>;
  refund(id: number, execute: boolean): Promise<{ simulated: { ok: boolean; result: string }; executed: { txHash: string; tx: TxInfo; refundedStroops: string } | null }>;
  reconcile(id: number, input: ReconcileInput): Promise<ReconcileResult>;
  selfTest(): Promise<SelfTestResult>;
  receipt(id: number): Promise<ReceiptInfo>;
  stats(): Promise<StatsInfo>;
  statsCheck(): Promise<HeartbeatRun>;
}
