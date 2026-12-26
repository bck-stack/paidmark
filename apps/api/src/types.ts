import type { IncomeDesk } from "./income.js";
import type {
  AuditReport,
  CctpSourceChain,
  CanonicalReceipt,
  HeartbeatRun,
  Deployment,
  PriceTag,
  EscrowStatsJson,
  FxHealthJson,
  FxQuoteJson,
  InvoiceJson,
  MilestoneReceiptJson,
  ReflectorSnapshot,
  Sep24Transaction,
  WebAuthnSigDataJson,
  WithdrawalTransfer,
  PaySymbol,
} from "@paidmark/sdk";
import type { AnchorInfo, Sep24InteractiveResult, Sep45Challenge, Sep45TokenResult } from "./anchor.js";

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

/**
 * The three demo keys and the relayer channel. `roleSeparation` is true
 * when the fee sponsor, the escrow arbiter and the recovery guardian are
 * three different keys.
 */
export interface RoleKeys {
  roleSeparation: boolean;
  /** `PAIDMARK_SPONSOR_SECRET`: fee source of every FeeBumpTransaction (and the Testnet demo faucet); no contract role. */
  feeSponsor: string;
  /** `PAIDMARK_ARBITER_SECRET`: `reconcile_direct_muxed_deposit`, `refund_unallocated_deposit`, `resolve_dispute`. */
  escrowArbiter: string;
  /** `PAIDMARK_GUARDIAN_SECRET`: CAP-71 demo recovery guardian, `propose_recovery` only. */
  recoveryGuardian: string;
  /** `PAIDMARK_CHANNEL_SECRET`: inner transaction source and creator of relayer invoices. */
  relayerChannel: string;
}

export interface HealthInfo {
  ok: true;
  protocolVersion: 30;
  network: "testnet";
  sponsorPublicKey: string;
  /** Escrow arbiter key this API signs with (409 `ArbiterNotManaged` when it is not the deployed arbiter). */
  arbiterPublicKey?: string;
  /** CAP-71 recovery guardian key this API signs with. */
  guardianPublicKey?: string;
  roleSeparation?: boolean;
  roles?: RoleKeys;
  channelPublicKey: string;
  demoPayerAccount: string | null;
  /** Server-held Testnet G... account that plays an external wallet in the SEP-0007 demo. */
  externalWalletAccount: string | null;
  contracts: {
    fxGuard: string;
    accountFactory: string;
    escrow: string;
    income?: string;
    passkeyAccountWasmHash: string;
    reflectorOracle: string;
    reflectorFiatOracle?: string;
    redstoneAdapter?: string;
    chainlinkProxy?: string;
    nativeXlmSac: string;
    usdcSac: string;
    eurcSac?: string;
    cctpTokenMessengerMinter?: string;
    cctpMessageTransmitter?: string;
    cctpForwarder?: string;
  };
}

export interface DemoStudioAccounts {
  contractor: string;
  taxVault: string;
  studioOps: string;
}

export interface StateInfo {
  network: "testnet";
  ledger: { sequence: number; protocolVersion: number };
  fx: FxHealthJson;
  stats: EscrowStatsJson;
  invoices: InvoiceView[];
  sponsor: { publicKey: string; xlmBalance: string | null; active: boolean };
  /** Testnet EURC the demo can still hand to visitors, in stroops. Its only source is Circle's faucet. */
  demoEurcStroops: string;
  roles?: RoleKeys;
  demoPayer: { account: string | null; xlmBalanceStroops: string | null };
  externalWallet: { account: string | null };
  /** Recipients of an invoice created without splits: the demo studio, whose keys this server holds. */
  demoStudio: DemoStudioAccounts;
  /** Creator address of invoices made through this API (its relayer channel); only these can be cancelled here. */
  apiCreator: string;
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

export interface QuoteInfo extends FxQuoteJson {
  currency: string;
  cpuInstructions: number;
}

/** A paid invoice as the books need it. */
export type BookEntry = Pick<InvoiceDetail, "invoice" | "receipts" | "txs">;

export interface InvoiceDetail {
  invoice: InvoiceView;
  receipts: MilestoneReceiptJson[];
  liveQuote: FxQuoteJson | null;
  liveQuoteError: string | null;
  /** The amount due now per token the invoice accepts, for the ones with a price. */
  liveQuotes: Record<string, FxQuoteJson>;
  /** Known funding and release tx hashes (recorded proofs and txs relayed by this API). */
  txs: { funding: string | null; releases: Record<string, string> };
  /**
   * Contractor protection state per milestone (`get_milestone_review`):
   * delivered, in review, disputed. Null when the escrow does not expose it.
   */
  milestoneReview: MilestoneReviewJson[] | null;
  /** Shares the escrow keeps because their recipients could not be paid (`get_held_shares`). */
  heldShares: HeldShareJson[];
}

/** `paidmark-escrow.get_held_shares` entry: what the recipient is owed in this invoice's token, over all invoices. */
export interface HeldShareJson {
  recipient: string;
  amount: string;
}

export interface ClaimHeldShareResult {
  invoiceId: number;
  recipient: string;
  paySymbol: string;
  paidStroops: string;
  txHash: string;
  tx: TxInfo;
}

/**
 * `paidmark-escrow.get_milestone_review` entry. Timestamps are Unix seconds;
 * 0 means not delivered (`delivered_at`) or not disputed (`disputed_at`,
 * `dispute_timeout_at`). After `dispute_timeout_at` anyone can settle an
 * undecided dispute by the split the invoice names.
 */
export interface MilestoneReviewJson {
  milestone_index: number;
  released: boolean;
  delivered_at: string;
  review_ends_at: string;
  disputed: boolean;
  disputed_at: string;
  dispute_timeout_at: string;
  /** SHA-256 the contractor signed at delivery, hex; kept after the payout. Null before a delivery. */
  file_hash: string | null;
  /** SHA-256 of the key the delivered file is locked with; null when it is not locked. */
  key_hash: string | null;
  /** Root of the tree over the pieces of the locked file. */
  pieces_root: string | null;
  /** That key, once the money for the file was set aside. */
  file_key: string | null;
  /** The decision that set money aside for a locked file: the contractor's part, when, and when the file was opened. "0" when not. */
  award_bps: number | null;
  awarded_at: string;
  opened_at: string;
  /** Until when the key may come or, once the file is open, until when it can be checked. */
  award_ends_at: string;
  /** SHA-256 of the secret with which the client's device confirms the opened file. */
  award_confirm: string | null;
  /** The contractor's part, in basis points, that each side would accept (`offer_split`). */
  payer_offer: number | null;
  contractor_offer: number | null;
  /** Hashes of sealed offers (`seal_offer`), hex; null without one. */
  payer_sealed: string | null;
  contractor_sealed: string | null;
}

/** An action on a milestone that needs a signature: the contractor's, the payer's or the arbiter's. */
export type MilestoneAction = "deliver" | "dispute" | "resolve" | "offer" | "seal";

export interface MilestoneDetails {
  /** `deliver` */
  fileHash?: string;
  /** `deliver`: SHA-256 of the key the file is locked with, and the root over its pieces. */
  keyHash?: string;
  piecesRoot?: string;
  /** `seal`: hash of the sealed split, or null to withdraw it. */
  seal?: string | null;
  /** `resolve` */
  payStudio?: boolean;
  /** `offer`: who makes it, and the contractor's part; null takes the offer back. */
  side?: "client" | "studio";
  studioBps?: number | null;
}

/** Until when the discount runs and when the invoice is due, in Unix seconds; 0 for neither. */
export function dateMoments(v: { earlyDays?: number; earlyUntil?: number; dueDays?: number; dueAt?: number }, now: number): { early: number; due: number } {
  const at = (days: number | undefined, moment: number | undefined) => moment ?? (days === undefined ? 0 : now + Math.round(days * 86_400));
  return { early: at(v.earlyDays, v.earlyUntil), due: at(v.dueDays, v.dueAt) };
}

export interface CreateInvoiceInput {
  reference: string;
  currency: "EUR" | "USD";
  amount: string;
  pay: PaySymbol;
  slippageBps: number;
  expiryDays: number;
  milestones: { label: string; bps: number }[];
  splits?: { recipient: string; bps: number }[];
  /** Further tokens the client may choose. Without it a euro invoice takes both EURC and USDC. */
  alsoAccept?: PaySymbol[];
  /** Who decides a dispute; without one the two sides agree or the deadline settles it. */
  arbiter?: string | null;
  /** How long a dispute may stay undecided, and the contractor's part when it does. */
  decisionHours?: number;
  undecidedBps?: number;
  /** Days from now a payment gets `earlyBps` of it back. */
  earlyDays?: number;
  earlyBps?: number;
  /** The same as a moment, for the last day an invoice document names. Unix seconds. */
  earlyUntil?: number;
  /** Days until the invoice is due; a later payment adds `lateBps` once. */
  dueDays?: number;
  /** The due date as a moment. Unix seconds. */
  dueAt?: number;
  lateBps?: number;
  /** SHA-256 (hex) of the seller's own invoice document; the file itself is never sent. */
  documentHash?: string;
  payer?: string | null;
}

export interface PrepareInfo {
  requestId: string;
  challengeHex32: string;
  signer: string;
  action: string;
  expiresAtLedger: number;
  amountStroops?: string;
  /** For a classic `G...` signer: the base64 `HashIdPreimage` its wallet signs with `signAuthEntry`. */
  authPreimageXdr?: string;
}

/** Answer to a `PrepareInfo` from a classic account's wallet: the 64-byte Ed25519 signature of `signAuthEntry`. */
export interface WalletSigJson {
  walletSignatureBase64: string;
}

/**
 * Passkey seller identity: `create_invoice` with the studio's own `C...`
 * passkey account as `creator` (it signs `creator.require_auth()`).
 */
export interface PrepareCreateInput extends CreateInvoiceInput {
  creatorAccount: string;
}

/** A passkey-signed seller action waiting for its WebAuthn assertion. */
export interface SellerPrepareInfo extends PrepareInfo {
  /** Pass back as `prepareId` to the matching submit route (same value as `requestId`). */
  prepareId: string;
  /** The 32-byte Soroban authorization payload, base64url: the WebAuthn challenge. */
  challengeBase64Url: string;
}

export interface SubmitCreateResult {
  invoiceId: number;
  muxedAddress: string;
  /** On-chain `creator`: the seller's own passkey smart account. */
  creator: string;
  txHash: string;
  tx: TxInfo;
  quote: FxQuoteJson;
}

/** What a payer needs to pay an invoice with a plain token transfer, from any wallet. */
export interface DepositBoxInfo extends DepositBoxToken {
  invoiceId: number;
  payer: string;
  /** Address derived from the escrow, the invoice and the payer (`deposit_box`). It takes every token of the invoice. */
  address: string;
  invoiceStatus: InvoiceView["status"];
  /** Each token the invoice accepts; the fields next to this list are those of the one that counts now. */
  tokens: DepositBoxToken[];
}

export interface DepositBoxToken {
  paySymbol: string;
  /** Settlement tokens waiting at the address. */
  balanceStroops: string;
  /** Live quote while the invoice is payable, else null. */
  dueStroops: string | null;
  /** The balance covers the invoice: `fund_from_box` would lock it. */
  fundable: boolean;
  /** The balance cannot fund the invoice any more: `refund_box` returns it without a signature. */
  refundable: boolean;
}

/**
 * `demo-wallet`: the server-held external wallet first sends the live quote
 * to its deposit box. `already-sent`: locks what `payer` already sent.
 */
/** `tooMuch` sends half a unit more than the invoice asks, to show that the excess comes back. */
export type FundFromBoxInput = { mode: "demo-wallet"; tooMuch?: boolean; pay?: PaySymbol } | { mode: "already-sent"; payer: string };

export interface FundFromBoxResult {
  invoiceId: number;
  payer: string;
  depositBox: string;
  transfer: { txHash: string; explorerUrl: string; amountStroops: string; memo: null } | null;
  txHash: string;
  tx: TxInfo;
  fundedStroops: string;
  fundingMethod: string;
  lockedRate: string;
  /** Early payment discount, sent back to the payer in the same transaction; "0" without one. */
  discountStroops: string;
  /** What came in above the amount due, already sent back to the payer. */
  returned: { txHash: string; amountStroops: string } | null;
}

export interface RefundBoxResult {
  invoiceId: number;
  payer: string;
  depositBox: string;
  paySymbol: string;
  refundedStroops: string;
  txHash: string;
  tx: TxInfo;
}

/** Arbiter path for a transfer that went to the shared `W...` address. */
export interface ReconcileInput {
  /**
   * Payer to bind on an invoice without one. The contract only accepts a
   * reconcile authorized by the escrow arbiter (this API's sponsor), and the
   * API only signs after it finds the payer's CAP-67 `transfer` event to the
   * invoice's `W...` address (`to_muxed_id == invoice id`).
   */
  payer?: string;
  /** The token that was sent; the first token of the invoice when absent. */
  pay?: PaySymbol;
}

export interface ReconcileResult {
  invoiceId: number;
  muxedAddress: string;
  payer: string;
  /** Hash of the verified transfer transaction, passed on-chain as `tx_ref` (reusable once). */
  txRef: string;
  txHash: string;
  tx: TxInfo;
  fundedStroops: string;
  fundingMethod: string;
  lockedRate: string;
}

export interface DeployPasskeyInput {
  credentialIdHex: string;
  publicKeyHex65: string;
  fundTestXlm: boolean;
  /** Open invoice this new account is about to pay: its amount is sent as test money instead of the XLM. */
  payInvoiceId?: number;
  /** The token it will pay in; the first token of the invoice when absent. */
  payWith?: PaySymbol;
  rpId?: string;
  /** Attach the API's recovery guardian key as the CAP-71 guardian (ignored when `guardian` is set). */
  enableGuardian?: boolean;
  /** Explicit CAP-71 recovery guardian (`G...` or `C...`). */
  guardian?: string;
  /** How long the owner can stop a new key that the guardian proposes; two days when absent. */
  recoveryDelaySecs?: number;
  /** Accept only signatures made with a fingerprint, a face or a PIN. */
  requireVerification?: boolean;
}

export interface DeployPasskeyResult {
  accountAddress: string;
  alreadyExisted: boolean;
  /** SHA-256 of the pinned RP ID, or null when the account accepts any origin. */
  rpIdHashHex: string | null;
  /** Active CAP-71 recovery guardian of the account (null: none). */
  guardian: string | null;
  /** True when the guardian is this API's recovery guardian key, so `POST /api/passkey/recover` can recover it. */
  guardianIsApiGuardian: boolean;
  /** Needed for `POST /api/passkey/recover`; only returned for a fresh deploy with the API guardian. */
  recoveryCode: string | null;
  tx: TxInfo | null;
  txHash: string | null;
  feeSponsoredStroops: number | null;
  fundingTxHash: string | null;
  fundedXlm: string | null;
}

/** On-chain signer metadata of a passkey account (`get_signer`). */
export interface PasskeyAccountInfo {
  accountId: string;
  credentialIdHex: string;
  publicKeyHex: string;
  rpIdHashHex: string | null;
  guardian: string | null;
  guardianIsApiGuardian: boolean;
  recoveryDelaySecs: number;
  requireVerification: boolean;
  /** A new key somebody proposed. It takes over at `readyAt` (Unix seconds) unless the owner stops it. */
  recovery: { credentialIdHex: string; publicKeyHex: string; readyAt: number } | null;
  authCount: number;
  rotationCount: number;
  createdLedger: number;
}

export interface RecoverPasskeyInput {
  accountId: string;
  /** Hex credential id of the replacement passkey. */
  newCredentialId: string;
  /** Hex 65-byte uncompressed P-256 public key of the replacement passkey. */
  newPublicKey: string;
  /** RP ID of the replacement passkey; must match the account's pinned RP ID hash. */
  newRpId?: string;
  /** Recovery code from the deploy response. */
  recoveryCode: string;
}

/** A proposed key. `POST /api/passkey/recover/finish` puts it on the account from `readyAt` on. */
export interface RecoverPasskeyResult {
  accountId: string;
  newCredentialId: string;
  newPublicKey: string;
  oldCredentialId: string;
  guardian: string;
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

export interface CancelResult {
  invoiceId: number;
  txHash: string;
  tx: TxInfo;
  refundedStroops: string;
  /** Refund recipient (null: the invoice was never funded). */
  payer: string | null;
  status: "Refunded";
  /** Who authorized `cancel_invoice`: the creator's passkey, or the relayer with the invoice's cancel code. */
  authorizedBy?: "creator-passkey" | "relayer-cancel-code";
}

export interface RequoteResult {
  invoiceId: number;
  txHash: string;
  tx: TxInfo;
  paySymbol: string;
  previousPayAmountStroops: string;
  /** Live quote now stored on the invoice; the slippage guard measures from here. */
  quotedPayAmountStroops: string;
  quotedFxRateE7: string;
  authorizedBy: "creator-passkey" | "relayer-cancel-code";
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
  reflector: ReflectorSnapshot & { fingerprint: string };
}

export interface RefundUnallocatedInput {
  /** The sender of the stranded transfer (`G...` or `C...`); the refund only ever goes back to it. */
  payer: string;
  /** The token that was sent; the invoice's own when absent. */
  pay?: PaySymbol;
}

export interface RefundUnallocatedResult {
  invoiceId: number;
  muxedAddress: string;
  payer: string;
  token: string;
  paySymbol: string;
  /** Hex `tx_ref` spent on-chain: the transfer's tx hash, or for an overpayment excess `sha256("paidmark-unallocated-excess-v1|" || tx hash)`. */
  txRef: string;
  refKind: "transfer" | "excess";
  refTransferTx: string;
  sentStroops: string;
  allocatedStroops: string;
  owedStroops: string;
  unallocatedBeforeStroops: string;
  refundedStroops: string;
  txHash: string;
  tx: TxInfo;
}

export interface CctpConfigInfo {
  domain: number;
  tokenMessengerMinter: string;
  messageTransmitter: string;
  cctpForwarder: string;
  cctpForwarderBytes32: string;
  attestationApi: string;
  /** Chains a payer can burn USDC on, with Circle's current fast-transfer fee. */
  sourceDomains: (CctpSourceChain & { fastFeeBps: number | null })[];
  live: { localDomain: number | null; messengerPaused: boolean | null; forwarderMessenger: string | null; forwarderTransmitter: string | null; reachable: boolean; error: string | null };
  note: string;
}

export interface CctpAttestationInfo {
  sourceDomain: number;
  txHash: string;
  status: number;
  messages: {
    status: string | null;
    message: string | null;
    attestation: string | null;
    decoded: unknown;
    forwardRecipient: string | null;
    readyToReceive: boolean;
  }[];
  error: string | null;
}

export interface CctpReturnPrepareInput {
  account: string;
  destinationDomain: number;
  evmRecipient: string;
  amountStroops: string;
  maxFeeStroops?: string;
}

export interface CctpReturnPrepareInfo extends PrepareInfo {
  /** "allow" lets Circle's contract collect the amount, "send" burns it. Each needs a signature. */
  step: "allow" | "send";
  destinationDomain: number;
  destinationChainName: string;
  evmRecipient: string;
  amountStroops: string;
  maxFeeStroops: string;
}

export interface CctpReturnSubmitResult {
  txHash: string;
  tx: TxInfo;
}

export interface CctpReceiveResult {
  forwardRecipient: string;
  amountStroops: string;
  txHash: string;
  tx: TxInfo;
}

export interface StatsInfo {
  /** The guard's answer about its price sources, with the age of every price. */
  prices: FxHealthJson;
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
  /** Null while the deployment has no income contract. */
  income?: IncomeDesk | null;
  health(): HealthInfo;
  state(): Promise<StateInfo>;
  quote(currency: "EUR" | "USD", amount: string, pay: PaySymbol): Promise<QuoteInfo>;
  getInvoice(id: number): Promise<InvoiceDetail>;
  deployPasskey(input: DeployPasskeyInput): Promise<DeployPasskeyResult>;
  getPasskey(accountId: string): Promise<PasskeyAccountInfo>;
  recoverPasskey(input: RecoverPasskeyInput): Promise<RecoverPasskeyResult>;
  finishRecovery(accountId: string): Promise<FinishRecoveryResult>;
  /** `cancel_recovery` for the passkey in use to sign; sent with `submitPrepared`. */
  prepareCancelRecovery(accountId: string): Promise<PrepareInfo>;
  verifyPasskey(input: {
    accountAddress?: string;
    publicKeyHex65?: string;
    rpId?: string;
    challengeHex32: string;
  } & WebAuthnSigDataJson): Promise<{ verified: boolean; cpuInstructions: number; method: string; contractId: string }>;
  escrowId(): string;
  /** What the example shop sells, signed by the demo studio. */
  demoPriceTag(): Promise<PriceTag>;
  createInvoice(input: CreateInvoiceInput): Promise<{ invoiceId: number; muxedAddress: string; txHash: string; tx: TxInfo; quote: FxQuoteJson; cancelCode: string }>;
  fundDemo(id: number, payWith?: PaySymbol): Promise<{ txHash: string; tx: TxInfo; muxedAddress: string; fundedStroops: string; lockedRate: string; topUpTxHash: string | null }>;
  fundWarm(id: number, payWith?: PaySymbol): Promise<{ topUpTxHash: string | null }>;
  fundPrepare(id: number, payer: string, payWith?: PaySymbol): Promise<PrepareInfo>;
  /** `confirmHash` is the SHA-256 of a secret on the client's device, which confirms a locked file after its check. */
  releasePrepare(id: number, milestoneIndex: number, confirmHash?: string): Promise<PrepareInfo>;
  submitPrepared(requestId: string, sig: WebAuthnSigDataJson | WalletSigJson): Promise<{ action: string; signedBy: "passkey" | "wallet"; txHash: string; tx: TxInfo; result: unknown }>;
  /** `awarded`: the money is set aside and only the studio has the key; `confirmSecret` lets the visitor's device settle. */
  releaseDemo(id: number, milestoneIndex: number): Promise<{ txHash: string; tx: TxInfo; receipt: unknown; awarded?: boolean; confirmSecret?: string }>;
  /** `execute: true` cancels via `cancel_invoice` and needs the invoice's `cancelCode`. */
  refund(id: number, execute: boolean, cancelCode?: string): Promise<{ simulated: { ok: boolean; result: string }; executed: { txHash: string; tx: TxInfo; refundedStroops: string } | null }>;
  /** Needs the per-invoice `cancelCode` returned by `createInvoice` (403 `InvalidCancelCode` otherwise). */
  cancel(id: number, cancelCode: string | undefined): Promise<CancelResult>;
  /** Passkey seller identity: challenge for `create_invoice` with `creatorAccount` as creator. */
  prepareCreate(input: PrepareCreateInput): Promise<SellerPrepareInfo>;
  /** Attaches the creator's WebAuthn assertion and submits `create_invoice` (fee-bumped). */
  submitCreate(prepareId: string, sig: WebAuthnSigDataJson): Promise<SubmitCreateResult>;
  /** Challenge for `cancel_invoice` on an open invoice whose creator is a passkey account. */
  prepareCancel(id: number): Promise<SellerPrepareInfo>;
  /** Attaches the creator's WebAuthn assertion and submits `cancel_invoice` (fee-bumped). */
  submitCancel(id: number, prepareId: string, sig: WebAuthnSigDataJson): Promise<CancelResult>;
  /** `requote_invoice` on an unpaid, unexpired relayer-created invoice; needs the same per-invoice `cancelCode` as `cancel`. */
  requote(id: number, cancelCode: string | undefined): Promise<RequoteResult>;
  /** Challenge for `requote_invoice` on an unpaid invoice whose creator is a passkey account. */
  prepareRequote(id: number): Promise<SellerPrepareInfo>;
  /** Attaches the creator's WebAuthn assertion and submits `requote_invoice` (fee-bumped). */
  submitRequote(id: number, prepareId: string, sig: WebAuthnSigDataJson): Promise<RequoteResult>;
  depositBox(id: number, payer: string, payWith?: string): Promise<DepositBoxInfo>;
  fundFromBox(id: number, input: FundFromBoxInput): Promise<FundFromBoxResult>;
  refundBox(id: number, payer: string): Promise<RefundBoxResult>;
  /** Permissionless `claim_held_share` for one split recipient of the invoice. */
  claimHeldShare(id: number, recipient: string): Promise<ClaimHeldShareResult>;
  reconcile(id: number, input: ReconcileInput): Promise<ReconcileResult>;
  /** `fileHash` (SHA-256 hex) is what `deliver` commits to on-chain. */
  milestonePrepare(id: number, milestoneIndex: number, action: MilestoneAction, details?: MilestoneDetails): Promise<PrepareInfo>;
  /** Permissionless once a dispute is past its deadline: the split the invoice names applies. */
  /** One side's sealed number for the desk. With both here one transaction opens them; `opened` is null until then. */
  openOffer(id: number, milestoneIndex: number, side: "client" | "studio", studioBps: number, saltHex: string): Promise<{ opened: { settled: boolean; txHash: string; tx: TxInfo } | null }>;
  /** Pays for an opened file with the secret of the client's device, or without it once the check time is over. */
  settleDelivery(id: number, milestoneIndex: number, secretHex: string | null): Promise<{ txHash: string; tx: TxInfo; receipt: MilestoneReceiptJson; alreadySettled?: boolean }>;
  /** Proves one piece of the opened file wrong; the money goes back. */
  proveBadPiece(id: number, milestoneIndex: number, bad: { piece: number; sealed: Uint8Array; plainHash: Uint8Array; path: Uint8Array[] }): Promise<{ txHash: string; tx: TxInfo; returnedStroops: string }>;
  /** Looks whether a decision set money aside for a locked file, and opens the file. */
  followAward(id: number, milestoneIndex: number): Promise<void>;
  /** Set by the app: told about money that moved without a request waiting for it. */
  onSwept?: (kind: "paid" | "returned", id: number, milestoneIndex: number, txHash: string) => void;
  settleLapsedDispute(id: number): Promise<{ txHash: string; tx: TxInfo; receipt: MilestoneReceiptJson | null }>;
  /** Demo studio invoices only: the studio delivers its next open milestone; null when there is nothing to deliver. */
  studioDeliver(id: number, fileHash: (milestoneIndex: number) => string): Promise<{ milestoneIndex: number; txHash: string; tx: TxInfo } | null>;
  /** Demo studio invoices only: the arbiter decides an open dispute. */
  studioArbitrate(id: number, milestoneIndex: number, payStudio: boolean): Promise<{ txHash: string; tx: TxInfo }>;
  /** `receipt` is null for a locked file: its key is on the ledger now, and the payout follows after the check time. */
  claimMilestone(id: number, milestoneIndex: number): Promise<{ txHash: string; tx: TxInfo; receipt: unknown }>;
  selfTest(): Promise<SelfTestResult>;
  receipt(id: number): Promise<ReceiptInfo>;
  stats(): Promise<StatsInfo>;
  /** Every invoice and token balance of the escrow, recomputed from its own storage. */
  audit(): Promise<AuditReport>;
  /** Every paid invoice with its receipts and transactions. */
  /** Invoices with a number above `after`; `next` is the `after` of the following page. */
  booksPage(after: number, limit: number): Promise<{ entries: BookEntry[]; next: number | null }>;
  statsCheck(): Promise<HeartbeatRun>;
  /** Arbiter-signed `refund_unallocated_deposit` of a verified, unallocated W... transfer back to its sender. */
  refundUnallocated(id: number, input: RefundUnallocatedInput): Promise<RefundUnallocatedResult>;
  anchorInfo(): Promise<AnchorInfo>;
  anchorChallenge(account: string): Promise<Sep45Challenge>;
  anchorToken(input: { account: string; authorizationEntries: string; validUntilLedger: number; challengeHex32?: string } & WebAuthnSigDataJson): Promise<Sep45TokenResult>;
  anchorTransaction(token: string, id: string): Promise<Sep24Transaction>;
  anchorCashoutPrepare(input: { token: string; id: string; account: string }): Promise<PrepareInfo & WithdrawalTransfer>;
  anchorCashoutSubmit(requestId: string, sig: WebAuthnSigDataJson): Promise<{ txHash: string; tx: TxInfo }>;
  anchorInteractive(input: { kind: "deposit" | "withdraw"; token: string; account: string; assetCode: string; amount?: string }): Promise<Sep24InteractiveResult>;
  cctpConfig(): Promise<CctpConfigInfo>;
  cctpAttestation(sourceDomain: number, txHash: string): Promise<CctpAttestationInfo>;
  cctpReceive(input: { message: string; attestation: string }): Promise<CctpReceiveResult>;
  cctpReturnPrepare(input: CctpReturnPrepareInput): Promise<CctpReturnPrepareInfo>;
  cctpReturnSubmit(requestId: string, sig: WebAuthnSigDataJson): Promise<CctpReturnSubmitResult>;
}
