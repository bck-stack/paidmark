import type { DateTermsJson } from "./dates.js";
/** Shape of `deployments/testnet.json`, written by `scripts/deploy-testnet.mjs`. */

export interface DeployedContract {
  contractId: string;
  wasmHash: string;
  wasmBytes: number;
  uploadTx: string | null;
  deployTx: string | null;
  explorerUrl: string;
}

export interface ProofRecord {
  step: number;
  title: string;
  txHash: string;
  ledger: number;
  explorerUrl: string;
  cpuInstructions: number;
  checkAuthCpuInstructions: number;
  resourceFeeStroops: number;
  feeChargedStroops: number | null;
  feeBumped: boolean;
  feeSource: string;
  innerSource: string;
  passkeyAuthEntries: number;
  contract?: string;
  invoiceId?: number;
  muxedAddress?: string;
  [extra: string]: unknown;
}

export interface Deployment {
  project: string;
  network: string;
  protocolVersion: number;
  networkPassphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  deployedAt: string;
  deployedAtLedger: number;
  deployer: string;
  contracts: {
    fxGuard: DeployedContract;
    passkeyAccount: { wasmHash: string; wasmBytes: number; uploadTx: string | null; note: string };
    accountFactory: DeployedContract;
    escrow: DeployedContract;
    /** Checks income proofs; reads the escrow and holds no money. */
    income?: DeployedContract;
    /** Deployed by the escrow, one instance per invoice and payer. */
    depositBox?: { wasmHash: string; wasmBytes: number; uploadTx: string | null; note: string };
  };
  references: {
    /** Reflector crypto feed (XLM, USDC). */
    reflectorOracle: string;
    reflectorOracleMainnet: string;
    /** Reflector fiat FX feed (real EUR/USD). */
    reflectorFiatOracle?: string;
    /** RedStone multi-feed adapter (second source for XLM and USDC). */
    redstoneAdapter?: string;
    /** Chainlink Data Feeds proxy (second source for EUR). */
    chainlinkProxy?: string;
    nativeXlmSac: string;
    usdcSac: string;
    /** Circle Testnet EURC, for euro invoices settled one to one. */
    eurcSac?: string;
    cctp?: { domain: number; tokenMessengerMinter: string; messageTransmitter: string; cctpForwarder: string };
    testAnchor?: { domain: string; webAuthForContractsEndpoint: string; webAuthContractId: string; transferServerSep24: string };
  };
  config: {
    maxStalenessSecs: number;
    depegToleranceBps: number;
    defaultSlippageBps: number;
    fiatMaxStalenessSecs?: number;
    secondaryMaxStalenessSecs?: number;
    maxDeviationBps?: number;
  };
  accounts: {
    deployerAndFeeSponsor: string;
    relayer: string;
    apiSponsor: string;
    /** Escrow arbiter (`PAIDMARK_ARBITER_SECRET`): reconcile, unallocated refunds, dispute resolution. */
    escrowArbiter?: string;
    /** CAP-71 demo recovery guardian (`PAIDMARK_GUARDIAN_SECRET`): `propose_recovery` only. */
    recoveryGuardian?: string;
    demoPayerPasskeyAccount: string;
    contractorPasskeyAccount: string;
    taxVault: string;
    studioOps: string;
    /** Studio passkey smart account that signed `create_invoice` and `cancel_invoice` as creator (Proof #15). */
    studioSellerPasskeyAccount?: string;
    externalPayer: string;
    /** Guardian-backed passkey account used by Proof #14 (CAP-71 recovery). */
    recoveryDemoPasskeyAccount?: string;
  };
  invoices: {
    invoiceId: number;
    reference: string;
    muxedAddress: string;
    expectedStatus: string;
    /** Settlement asset of the showcase invoice (`XLM` when absent). */
    payAsset?: string;
  }[];
  passkeyPreview: { account: string; verified: boolean; cpuInstructions: number };
  /** RP ID hash pinning of the demo passkey accounts. */
  rpIdPinning?: {
    rpId: string;
    rpIdHash: string;
    pinnedAccounts: string[];
    proofStep: number;
    proofTx: string;
    wrongOriginRpId: string;
    wrongOriginRejection: string;
    accountSalt: string;
  };
  /** CAP-71 guardian recovery demo (Proof #14), written by `scripts/deploy-testnet.mjs`. */
  guardianRecovery?: {
    account: string;
    guardian: string;
    guardianRole: string;
    scope: string;
    proofStep: number;
    proofTx: string;
    oldCredentialIdHex: string;
    newCredentialIdHex: string;
    rotationCount: number;
    guardianPaymentRejection: string;
  };
  /** Live EUR -> USDC showcase invoice left Funded (Proof #16), written by `scripts/create-usdc-showcase.mjs`. */
  usdcShowcase?: {
    invoiceId: number;
    reference: string;
    invoiceAmount: string;
    settlementAsset: "USDC";
    payAssetSac: string;
    muxedAddress: string;
    fundedStroops: string;
    lockedFxRateE7: string;
    milestones: { label: string; bps: number }[];
    splits: { recipient: string; bps: number }[];
    payer: string | null;
    createTx: string;
    fundingTx: string;
    usdcTopUpTx: string | null;
    releaseSimulationPaidStroops: string;
    proofStep: number;
  };
  /** Passkey seller identity (Proof #15), written by `scripts/prove-passkey-seller.mjs`. */
  passkeySeller?: {
    account: string;
    rpId: string;
    rpIdHash: string | null;
    credentialIdHex: string;
    publicKeyHex: string;
    deployTx: string | null;
    invoiceId: number;
    createTx: string;
    fundingTx: string;
    cancelTx: string;
    refundedStroops: string;
    refundedTo: string | null;
    authCount: number;
    relayerCancelRejected: number;
    proofStep: number;
  };
  /** Three distinct demo keys: fee sponsor, escrow arbiter, recovery guardian. */
  roleSeparation?: {
    roleSeparation: boolean;
    feeSponsor: string;
    escrowArbiter: string;
    recoveryGuardian: string;
    relayerChannel: string;
    note: string;
  };
  /** Live `refund_unallocated_deposit` proof, written by `scripts/deploy-testnet.mjs`. */
  unallocatedRefund?: {
    invoiceId: number;
    payer: string;
    transferTx: string;
    sentStroops: string;
    liveQuoteStroops: string;
    reconcileRejection: string;
    refundTx: string;
    refundedStroops: string;
    replayRejection: string;
    proofStep: number;
  };
  /** Live `requote_invoice` proof, written by `scripts/deploy-testnet.mjs`. */
  requote?: {
    invoiceId: number;
    previousPayAmountStroops: string;
    quotedPayAmountStroops: string;
    quotedFxRateE7: string;
    txHash: string;
    proofStep: number;
  };
  /** Live SDF Test Anchor SEP-45 / SEP-24 verification, written by `scripts/prove-anchor-sep45.mjs`. */
  anchor?: Record<string, unknown>;
  /** Live CCTP contract reachability on Stellar Testnet. */
  cctp?: Record<string, unknown>;
  /** Written by `scripts/extend-ttl.mjs`: last TTL extension per ledger entry. */
  ttl?: {
    extendedAt: string;
    ledger: number;
    extendToLedgers: number;
    entries: { label: string; kind: string; liveUntilLedger: number; estimatedExpiry: string; txHash: string | null }[];
  };
  proofs: ProofRecord[];
  setupTransactions: { title: string; txHash: string; ledger: number; explorerUrl: string }[];
  [extra: string]: unknown;
}

/** One more token an invoice can be paid in, with its creation quote. */
export interface PayOptionJson {
  symbol: string;
  token: string;
  quoted_pay_amount_stroops: string;
  quoted_fx_rate_e7: string;
}

/** On-chain `Invoice` struct as returned by `get_invoice`, JSON-normalized. */
export interface InvoiceJson {
  id: string;
  creator: string;
  payer: string | null;
  reference: string;
  /** SHA-256 of the invoice document this one asks to be paid. */
  document: string | null;
  invoice_currency: string;
  invoice_amount_e7: string;
  pay_token: string;
  pay_symbol: string;
  /** The other tokens the client may choose; after the payment, the ones it did not choose. */
  also_accepts: PayOptionJson[];
  max_slippage_bps: number;
  expiry_ts: string;
  created_at: string;
  created_ledger: number;
  milestones: { label: string; bps: number }[];
  released: boolean[];
  splits: { recipient: string; bps: number }[];
  /** Who may decide a dispute; null leaves it to the two sides and the deadline below. */
  arbiter: string | null;
  /** A dispute older than this many seconds is split by `undecided_bps`. */
  decision_secs: string;
  /** The contractor's part of a disputed milestone that nobody decided in time. */
  undecided_bps: number;
  /** Early payment discount, due date and late fee. */
  dates: DateTermsJson;
  status: "Draft" | "Funded" | "PartiallyReleased" | "Completed" | "Refunded";
  quoted_pay_amount_stroops: string;
  quoted_fx_rate_e7: string;
  funded_amount: string;
  released_amount: string;
  refunded_amount: string;
  /** Early payment discount that went back to the payer; not part of `funded_amount`. */
  discount_amount: string;
  /** Late fee the payment included, in the invoice currency. */
  late_fee_e7: string;
  locked_pay_usd_e7: string;
  locked_fx_rate_e7: string;
  funded_at: string;
  funded_ledger: number;
  funding_method: "None" | "MuxedDeposit" | "DirectReconcile" | "DepositBox";
}

export interface MilestoneReceiptJson {
  invoice_id: string;
  milestone_index: number;
  label: string;
  payout_amount: string;
  payout_usd_e7: string;
  locked_fx_rate_e7: string;
  payouts: { recipient: string; bps: number; amount: string }[];
  released_at: string;
  released_ledger: number;
}

export interface FxQuoteJson {
  invoice_currency: string;
  pay_symbol: string;
  invoice_amount_e7: string;
  invoice_usd_e7: string;
  invoice_price_e7: string;
  pay_usd_e7: string;
  fx_rate_e7: string;
  pay_amount_stroops: string;
  oracle_timestamp: string;
  ledger_sequence: number;
  /** False while no fresh second price confirms the first one. */
  confirmed?: boolean;
}

/**
 * `paidmark-fx-guard.health`: Reflector crypto prices (XLM, USDC), the real
 * EUR/USD rate of the Reflector fiat feed, and the second sources: RedStone
 * for XLM and USDC, Chainlink for EUR.
 */
export interface FxHealthJson {
  xlm_usd_e7: string;
  usdc_usd_e7: string;
  eur_usd_e7: string;
  usdc_depeg_healthy: boolean;
  oldest_timestamp: string;
  fiat_timestamp: string;
  stale: boolean;
  ledger_timestamp: string;
  ledger_sequence: number;
  max_staleness_secs: string;
  fiat_max_staleness_secs: string;
  depeg_tolerance_bps: number;
  secondary_xlm_usd_e7: string;
  secondary_usdc_usd_e7: string;
  secondary_timestamp: string;
  secondary_fresh: boolean;
  secondary_max_staleness_secs: string;
  secondary_eur_usd_e7: string;
  secondary_eur_timestamp: string;
  secondary_eur_fresh: boolean;
  secondary_eur_window_secs: string;
  xlm_deviation_bps: number;
  usdc_deviation_bps: number;
  eur_deviation_bps: number;
  max_deviation_bps: number;
  diverged: boolean;
}

export interface EscrowStatsJson {
  total_invoices: number;
  funded_invoices: number;
  completed_invoices: number;
  refunded_invoices: number;
  milestones_released: number;
  direct_reconciliations: number;
  total_funded_usd_e7: string;
  next_invoice_id: string;
}
