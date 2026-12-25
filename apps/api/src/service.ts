/**
 * Live Testnet implementation of the Paidmark API.
 *
 * Every write goes through the gasless sponsor relayer: the inner
 * transaction's source is a relayer channel account and it is wrapped in a
 * `FeeBumpTransaction` whose fee source is the sponsor. Passkey accounts
 * therefore never hold XLM for fees.
 */
import type { AutopayDraft, AutopayOrder } from "./autopay.js";
import { DEMO_STUDIO } from "./delivery.js";
import { STUDIO_MIN_SPLIT_BPS } from "./demo-studio.js";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { horizonAccount, horizonGet } from "./horizon.js";
import { readInvoiceEvents } from "./ledger-events.js";
import {
  readInvoices,
  STATS_VERSION,
  auditEscrow,
  type AuditReport,
  CCTP_FINALITY,
  CCTP_SOURCE_DOMAINS,
  CCTP_STELLAR_TESTNET,
  cctpAmountToStellarStroops,
  cctpAttestationUrl,
  contractToBytes32Hex,
  isForwardRecipient,
  parseCctpMessage,
  reflectorSnapshotOf,
  canonicalJson,
  canonicalReceipt,
  fingerprintOf,
  reflectorFingerprint,
  runLiveHeartbeat,
  sha256Hex,
  taxSplitSummary,
  verifyHeartbeatRun,
  type HeartbeatRun,
  Asset,
  CURRENCY_SYMBOL,
  signPriceTag,
  type PriceTag,
  Keypair,
  Operation,
  StrKey,
  TESTNET,
  TESTNET_USDC_ISSUER,
  testnetIssuerOf,
  payProblem,
  paidIn,
  acceptedSymbols,
  coversInvoice,
  type PaySymbol,
  TransactionBuilder,
  PaidmarkContractError,
  PaidmarkStellar,
  sendAndConfirm,
  withFreshSequence,
  buildWebAuthnSigScVal,
  bytesToHex,
  createSoftwarePasskey,
  decodeMuxedContractLocal,
  deriveDepositBoxAddress,
  rpIdHash,
  RECOVERY_DELAY_SECS,
  deriveInvoiceAddress,
  errorMessage,
  friendbotFund,
  friendbotMergeInto,
  fromE7,
  nativeBalanceStroops,
  hexToBytes,
  normalizeDomain,
  importSoftwarePasskey,
  parseInvoiceAddress,
  scv,
  sigDataFromJson,
  sigDataToJson,
  signWithSoftwarePasskey,
  toE7,
  validateBps,
  withdrawalTransfer,
  type Deployment,
  type EscrowStatsJson,
  type ExternalSignature,
  type FxHealthJson,
  type FxQuoteJson,
  type InvoiceJson,
  type InvokeResult,
  type AuthSigner,
  type DelegatesAuthSigner,
  type MilestoneReceiptJson,
  type PasskeyAuthSigner,
  type PendingInvocation,
  type SoftwarePasskey,
  type Sep24Transaction,
  type WebAuthnSigDataJson,
  type WithdrawalTransfer,
  type xdr,
  parcelHash,
  type BadPiece,
  offerSeal,
} from "@paidmark/sdk";
import { assertDemoFundingCap, withinDemoFundingCap } from "./demo-limits.js";
import { deriveCancelCode, recoveryCodeFor, verifyCancelCode, verifyRecoveryCode } from "./guardian.js";
import { DemoWork, SPOILED_REFERENCE } from "./demo-work.js";
import { IncomeDesk } from "./income.js";
import { Lanes } from "./lanes.js";
import { OfferDesk } from "./offer-desk.js";
import { Settlement } from "./settlement.js";
import { TestAnchor, limitedFetch, type FetchLike } from "./anchor.js";
import { findInvoiceTransfers, listInvoiceTransfers, owedToPayer } from "./transfers.js";
import { DEMO_USDC_CAP_STROOPS, USDC_PURCHASE_BUFFER_STROOPS, amountToStroops, boundedSendMax, cheapestXlmPath, planUsdcPurchase, stroopsToAmount, type StrictReceivePath } from "./usdc.js";
import {
  HttpError,
  dateMoments,
  type ApiService,
  type CancelResult,
  type DepositBoxInfo,
  type DepositBoxToken,
  type FundFromBoxInput,
  type FundFromBoxResult,
  type RefundBoxResult,
  type RequoteResult,
  type CctpAttestationInfo,
  type CctpConfigInfo,
  type CctpReceiveResult,
  type RefundUnallocatedInput,
  type RefundUnallocatedResult,
  type RoleKeys,
  type CreateInvoiceInput,
  type DeployPasskeyInput,
  type DemoStudioAccounts,
  type DeployPasskeyResult,
  type HealthInfo,
  type BookEntry,
  type InvoiceDetail,
  type InvoiceView,
  type MilestoneAction,
  type MilestoneDetails,
  type MilestoneReviewJson,
  type PasskeyAccountInfo,
  type PrepareCreateInput,
  type PrepareInfo,
  type ReceiptInfo,
  type ReconcileInput,
  type ReconcileResult,
  type RecoverPasskeyInput,
  type RecoverPasskeyResult,
  type FinishRecoveryResult,
  type SelfTestCheck,
  type SelfTestResult,
  type SellerPrepareInfo,
  type StateInfo,
  type StatsInfo,
  type StatsSnapshot,
  type SubmitCreateResult,
  type ClaimHeldShareResult,
  type HeldShareJson,
  type TxInfo,
  type WalletSigJson,
} from "./types.js";

const STATE_CACHE_MS = 4_000;
const STATS_CACHE_MS = 15_000;
/** Invoices scanned for the stats invariant (ids 1001 onward). */
/** Every invoice id the escrow has given out so far. */
const upTo = (nextInvoiceId: string | number): number[] => Array.from({ length: Math.max(0, Number(nextInvoiceId) - 1001) }, (_, i) => 1001 + i);
/** Heartbeat runs triggered through `POST /api/stats/check`, kept in memory only. */
const MAX_SESSION_RUNS = 50;
/** About 7 days of 5-second ledgers. */
const TTL_WARN_LEDGERS = 120_960;
/** What the invoices of the ready desk say. */
const READY_INVOICE = {
  reference: "North Quay brand sheet",
  currency: "EUR",
  amount: "2",
  pay: "USDC",
  slippageBps: 300,
  expiryDays: 30,
  milestones: [{ label: "Brand sheet", bps: 10_000 }],
} as const satisfies CreateInvoiceInput;
const PENDING_TTL_MS = 5 * 60_000;
/** How long a payment signed before the money is there stays valid: one day. */
const AUTOPAY_LEDGERS = 17_280;
const PASSKEY_FUND_XLM = "300";
const MIN_SPONSOR_XLM = 50;
/** `fund-demo` tops the demo payer up when it holds less than the quote plus this buffer. */
const DEMO_PAYER_BUFFER_XLM = "50";
/** USDC bought for the demo payer on top of a payment it cannot cover (12 USDC). */
const DEMO_PAYER_USDC_STOCK_STROOPS = 120_000_000n;
/** Restocked in the background when it holds less than this (7 USDC, more than one 5 EUR demo invoice). */
const DEMO_PAYER_USDC_LOW_STROOPS = 70_000_000n;
/** Most milestones an invoice can have, as in the escrow contract. */
const MAX_MILESTONES = 5;
/** Dispute terms of an invoice that sets none: two weeks to agree, then half each. */
const DEFAULT_DECISION_HOURS = 14 * 24;
const DEFAULT_UNDECIDED_BPS = 5_000;
/** What the demo wallet sends on top when it is asked to pay too much (0.50). */
const DEMO_EXCESS_STROOPS = 5_000_000n;
/** Most EURC one demo payment gets. EURC has no market on the Testnet SDEX, so the stock comes from Circle's faucet. */
const DEMO_EURC_CAP_STROOPS = 100_000_000n;
/** Below this the demo studio's EURC is collected in the background: three visitors at 2 EURC. */
const DEMO_EURC_LOW_STROOPS = 60_000_000n;
/** Starting balance of a demo studio account: its reserve with two trustlines, and some room. */
const STUDIO_ACCOUNT_XLM = "5";
/** Top-ups bring the demo payer to the quote plus this amount. */
const DEMO_PAYER_TARGET_XLM = "500";
/** The sponsor is refilled with a Friendbot merge before a top-up would drop it below this. */
const SPONSOR_FLOOR_XLM = "1000";
/** RP ID of server-held software passkeys; their accounts pin SHA-256 of it. */
export const DEMO_RP_ID = "paidmark.local";
/** Domain of the single-use reference for refunding the excess of a reconciled overpayment. */
export const EXCESS_REF_DOMAIN = "paidmark-unallocated-excess-v1";

/** `sha256("paidmark-unallocated-excess-v1|" || tx hash)`, hex: the excess refund reference of a reconciled transfer. */
export function excessRefFor(txHash: string): string {
  return createHash("sha256").update(`${EXCESS_REF_DOMAIN}|${txHash.toLowerCase()}`).digest("hex");
}

interface InvoiceTxs {
  funding: string | null;
  releases: Record<string, string>;
}

type Log = (msg: string) => void;

interface Pending {
  action: "fund" | "release" | MilestoneAction | "create" | "cancel" | "requote" | "cashout" | "income" | "cancel-recovery";
  invoiceId: number;
  /** Address whose passkey must sign the payload. */
  signer: string;
  invocation: PendingInvocation;
  milestoneIndex?: number;
  expires: number;
}

/** How long after it was last shown a deposit box is checked for money. */
const BOX_WATCH_MS = 60 * 60_000;
const BOX_WATCH_MAX = 100;
/** Actions submitted through the generic `submitPrepared`. */
const GENERIC_ACTIONS = new Set<Pending["action"]>(["fund", "release", "deliver", "dispute", "resolve", "offer", "seal", "income"]);

/** How many transactions of different invoices can be on their way at the same time. */
const LANES = 4;
const HORIZON_LAG_MS = 10_000;
/** Below this the sponsor buys more USDC while nobody waits: about two payments of the demo. */
const DEMO_USDC_LOW_STROOPS = 50_000_000n;

/** Serializes submissions so an account never races its own sequence number. */
class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/** Circle's Testnet USDC or EURC as a classic asset. */
const classicAsset = (code: string): Asset => new Asset(code, testnetIssuerOf(code));

function txInfo(r: InvokeResult): TxInfo {
  return {
    txHash: r.hash,
    ledger: r.ledger,
    explorerUrl: r.explorerUrl,
    cpuInstructions: r.cpuInstructions,
    checkAuthCpuInstructions: r.checkAuthCpuInstructions,
    feeBumped: r.feeBumped,
    feeSource: r.feeSource,
    feeSponsoredStroops: r.feeChargedStroops,
    userFeeStroops: 0,
  };
}

/** `Option<FileLock>` of the escrow. */
const fileLock = (keyHash?: string, piecesRoot?: string): xdr.ScVal =>
  scv.option(keyHash && piecesRoot ? scv.struct({ key_hash: scv.bytes(hexToBytes(keyHash)), pieces_root: scv.bytes(hexToBytes(piecesRoot)) }) : null);

/** `DateTerms` of the escrow, counted from now: until when a discount applies, and what a payment after the due date adds. */
function dateTerms(input: CreateInvoiceInput, now: number): xdr.ScVal {
  const { early, due } = dateMoments(input, now);
  return scv.struct({
    early_until: scv.u64(early),
    early_bps: scv.u32(input.earlyBps ?? 0),
    due_ts: scv.u64(due),
    late_bps: scv.u32(input.lateBps ?? 0),
  });
}

/** `DisputeTerms` of the escrow: who decides, how long that may take, and what happens without a decision. */
function disputeTerms(arbiter: string | null, decisionHours = DEFAULT_DECISION_HOURS, undecidedBps = DEFAULT_UNDECIDED_BPS): xdr.ScVal {
  return scv.struct({
    arbiter: scv.option(arbiter ? scv.address(arbiter) : null),
    decision_secs: scv.u64(decisionHours * 3_600),
    undecided_bps: scv.u32(undecidedBps),
  });
}

const tokenOfBox = (box: Pick<DepositBoxInfo, "tokens"> & DepositBoxToken, symbol: string): DepositBoxToken => box.tokens.find((t) => t.paySymbol === symbol) ?? box;

function contractErrorName(e: unknown): string {
  if (e instanceof PaidmarkContractError) return e.errorName ?? e.message;
  return errorMessage(e);
}

export interface LiveServiceOptions {
  deployment: Deployment;
  /** Fee sponsor: pays every FeeBumpTransaction (and Testnet demo top-ups); holds no contract role. */
  sponsorSecret?: string;
  channelSecret?: string;
  /** Escrow arbiter: reconcile, unallocated refunds. Ephemeral (and not the deployed arbiter) when unset. */
  arbiterSecret?: string;
  /** CAP-71 demo recovery guardian: `propose_recovery` only. Ephemeral when unset. */
  guardianSecret?: string;
  demoPayerAccount?: string;
  demoPayerPasskeyB64?: string;
  /** Testnet G... secret of the wallet that plays an external SEP-0007 payer. Ephemeral when unset. */
  externalPayerSecret?: string;
  /** `deployments/live-runs.json`, written by `scripts/run-live-heartbeat.mjs`. */
  liveRunsPath?: string;
  log?: Log;
  /** HTTP client for the SDF Test Anchor and Circle's attestation API (tests inject a stub). */
  fetchImpl?: FetchLike;
}

export class LiveService implements ApiService {
  readonly d: Deployment;
  readonly chain: PaidmarkStellar;
  private sponsor: Keypair;
  private channel: Keypair;
  private readonly arbiter: Keypair;
  private readonly guardian: Keypair;
  private readonly ephemeral: { sponsor: boolean; channel: boolean; arbiter: boolean; guardian: boolean };
  private readonly anchor: TestAnchor;
  private readonly fetchImpl: FetchLike;
  private demo: { account: string; passkey: SoftwarePasskey } | null = null;
  private demoInit: Promise<void> | null = null;
  private readonly demoEnv: { account?: string; passkeyB64?: string };
  private readonly external: Keypair;
  /** The demo studio, recipient of invoices created without splits. Derived, so a restart finds the same accounts. */
  private incomeDesk: IncomeDesk | null = null;
  private readonly studio: { contractor: Keypair; taxVault: Keypair; studioOps: Keypair };
  private studioReady: Promise<void> | null = null;
  private readonly externalEphemeral: boolean;
  private externalReady: Promise<void> | null = null;
  /** Transactions with the relayer channel as their source: the ones it authorizes itself, and those that take the next number of a contract. */
  private readonly lock = new Mutex();
  /** Every other transaction, several at a time. */
  private readonly lanes = new Lanes((job) => this.inOrder(job));
  /** Transfers of the demo's external wallet. */
  private readonly externalLock = new Mutex();
  /** Deliveries of the demo studio: its contractor is their source, so they never hold up a payment. */
  private readonly studioLock = new Mutex();
  private readonly pending = new Map<string, Pending>();
  private stateCache: { at: number; value: Promise<StateInfo> } | null = null;
  private readonly log: Log;
  /** Background work that failed. No answer carries it, so it goes to `console.warn`, which is reported. */
  private readonly warn: Log;
  /** Funding and release tx hashes per invoice, seeded from recorded proofs. */
  private readonly txLog = new Map<number, InvoiceTxs>();
  private readonly liveRunsPath: string | null;
  private readonly sessionRuns: HeartbeatRun[] = [];
  private statsCache: { at: number; value: Promise<StatsInfo> } | null = null;
  private sponsorRefill: Promise<void> | null = null;

  constructor(opts: LiveServiceOptions) {
    this.d = opts.deployment;
    this.liveRunsPath = opts.liveRunsPath ?? null;
    this.log = opts.log ?? ((m) => console.log(`[api] ${m}`));
    this.warn = opts.log ?? ((m) => console.warn(`[api] ${m}`));
    this.ephemeral = { sponsor: !opts.sponsorSecret, channel: !opts.channelSecret, arbiter: !opts.arbiterSecret, guardian: !opts.guardianSecret };
    this.sponsor = opts.sponsorSecret ? Keypair.fromSecret(opts.sponsorSecret) : Keypair.random();
    this.channel = opts.channelSecret ? Keypair.fromSecret(opts.channelSecret) : Keypair.random();
    this.arbiter = opts.arbiterSecret ? Keypair.fromSecret(opts.arbiterSecret) : Keypair.random();
    const studioKey = (role: string): Keypair =>
      Keypair.fromRawEd25519Seed(createHash("sha256").update(`paidmark-demo-studio-v1|${role}|`).update(this.channel.rawSecretKey()).digest());
    this.studio = { contractor: studioKey("contractor"), taxVault: studioKey("tax-vault"), studioOps: studioKey("studio-ops") };
    this.demoWork = new DemoWork(this.studio.contractor.rawSecretKey(), this.escrowId());
    this.guardian = opts.guardianSecret ? Keypair.fromSecret(opts.guardianSecret) : Keypair.random();
    this.fetchImpl = opts.fetchImpl ?? limitedFetch;
    this.anchor = new TestAnchor(this.fetchImpl, undefined, this.d.networkPassphrase);
    // The account comes with the deployment: the same key has another address on every factory.
    this.demoEnv = { account: this.d.accounts.demoPayerPasskeyAccount || opts.demoPayerAccount, passkeyB64: opts.demoPayerPasskeyB64 };
    this.externalEphemeral = !opts.externalPayerSecret;
    this.external = opts.externalPayerSecret ? Keypair.fromSecret(opts.externalPayerSecret) : Keypair.random();
    this.chain = new PaidmarkStellar({ rpcUrl: this.d.rpcUrl, readSource: this.channel.publicKey() });
    for (const p of this.d.proofs) {
      if (!p.invoiceId) continue;
      const rec = p.receipt as { milestone_index?: number } | undefined;
      if (rec && typeof rec.milestone_index === "number") this.noteTx(p.invoiceId, "release", p.txHash, rec.milestone_index);
      else if (/deposit_for_invoice|token\.transfer|fund_from_box/.test(p.title)) this.noteTx(p.invoiceId, "funding", p.txHash);
    }
  }

  /** The demo studio's files. */
  readonly demoWork: DemoWork;
  /** Follows approved files until their money has moved. */
  readonly settlement = new Settlement({
    call: (method, args) => this.callEscrow(method, args),
    reviewOf: (id) => this.readReview(id),
    note: (id, idx, r) => this.noteTx(id, "release", r.hash, idx),
    onSwept: (kind, id, idx, txHash) => this.onSwept(kind, id, idx, txHash),
    onChange: () => (this.stateCache = null),
    log: (m) => this.log(m),
    warn: (m) => this.warn(m),
  });
  /** Told about money that moved without a request waiting for it. */
  onSwept: (kind: "paid" | "returned", id: number, milestoneIndex: number, txHash: string) => void = () => undefined;
  /** Holds sealed numbers until both sides have given theirs. */
  offers: OfferDesk | null = null;
  private readonly offerLock = new Mutex();

  /** Deposit boxes shown to a payer lately, checked by `sweepDepositBoxes`. */
  private readonly watchedBoxes = new Map<string, { id: number; payer: string; until: number }>();
  private readonly boxFunding = new Map<string, Promise<FundFromBoxResult>>();

  private noteTx(invoiceId: number, kind: "funding" | "release", hash: string, milestone?: number): void {
    const entry = this.txLog.get(invoiceId) ?? { funding: null, releases: {} };
    if (kind === "funding") entry.funding ??= hash;
    else if (milestone !== undefined) entry.releases[String(milestone)] = hash;
    this.txLog.set(invoiceId, entry);
  }

  /** Funds ephemeral keys via Friendbot and loads the demo payer passkey. */
  async init(): Promise<void> {
    // The arbiter and the guardian only sign auth entries (no fees), but a
    // G... account must exist on the ledger for its signature to verify.
    for (const [name, kp, eph] of [
      ["fee sponsor", this.sponsor, this.ephemeral.sponsor],
      ["relayer channel", this.channel, this.ephemeral.channel],
      ["escrow arbiter", this.arbiter, this.ephemeral.arbiter],
      ["recovery guardian", this.guardian, this.ephemeral.guardian],
    ] as const) {
      if (eph || !(await this.accountExists(kp.publicKey()))) {
        await friendbotFund(kp.publicKey());
        this.log(`${eph ? "ephemeral " : ""}${name} funded by Friendbot: ${kp.publicKey()}`);
      } else {
        this.log(`${name}: ${kp.publicKey()}`);
      }
    }
    void this.openLanes();
    this.ensureStudio().catch((e: unknown) => this.warn(`demo studio accounts not ready, the next invoice tries again: ${errorMessage(e)}`));
    if (this.demoEnv.account && this.demoEnv.passkeyB64) {
      const exported = JSON.parse(Buffer.from(this.demoEnv.passkeyB64, "base64").toString("utf8"));
      this.demo = { account: this.demoEnv.account, passkey: await importSoftwarePasskey(exported) };
      this.log(`demo payer passkey account: ${this.demo.account}`);
    } else {
      this.log("no demo payer passkey configured; one is created on first demo payment");
    }
  }

  /** Opens the sending accounts one by one; payments start before the last one is there. Derived, so a restart finds the same ones. */
  private async openLanes(): Promise<void> {
    for (let i = 0; i < LANES; i++) {
      const lane = Keypair.fromRawEd25519Seed(createHash("sha256").update(`paidmark-lane-v1|${i}|`).update(this.channel.rawSecretKey()).digest());
      try {
        if (!(await this.accountExists(lane.publicKey()))) await friendbotFund(lane.publicKey());
        this.lanes.add(lane);
      } catch (e) {
        this.warn(`sending account ${i + 1} of ${LANES} could not be opened, the others carry its payments: ${errorMessage(e)}`);
      }
    }
    this.log(`${this.lanes.size} sending accounts open`);
  }

  demoPriceTag(): Promise<PriceTag> {
    const { contractor } = this.studio;
    return signPriceTag(
      { networkPassphrase: this.chain.networkPassphrase, escrow: this.escrowId(), payTo: contractor.publicKey(), name: "Brand sheet no. 7", currency: "EUR", amount: "2", pay: "USDC", notify: DEMO_STUDIO, until: null },
      contractor,
    );
  }

  studioAccounts(): DemoStudioAccounts {
    return { contractor: this.studio.contractor.publicKey(), taxVault: this.studio.taxVault.publicKey(), studioOps: this.studio.studioOps.publicKey() };
  }

  /** Opens the demo studio's accounts with their USDC and EURC trustlines, once, in one transaction. */
  private ensureStudio(): Promise<void> {
    if (!this.studioReady) {
      const ready = (async () => {
        const missing: Keypair[] = [];
        for (const kp of Object.values(this.studio)) if (!(await this.accountExists(kp.publicKey()))) missing.push(kp);
        if (missing.length === 0) return;
        const hash = await this.submitClassic(
          this.sponsor,
          (b) => {
            for (const kp of missing) {
              const source = kp.publicKey();
              b.addOperation(Operation.createAccount({ source: this.sponsor.publicKey(), destination: source, startingBalance: STUDIO_ACCOUNT_XLM }));
              for (const code of ["USDC", "EURC"]) b.addOperation(Operation.changeTrust({ source, asset: classicAsset(code) }));
            }
            return b;
          },
          missing,
        );
        this.log(`demo studio accounts opened (${hash})`);
      })();
      this.studioReady = ready;
      ready.catch(() => {
        if (this.studioReady === ready) this.studioReady = null;
      });
    }
    return this.studioReady;
  }

  private async accountExists(pub: string): Promise<boolean> {
    return (await horizonAccount(this.d.horizonUrl, pub)) !== null;
  }

  private async ensureDemoPayer(): Promise<{ account: string; passkey: SoftwarePasskey }> {
    if (this.demo) return this.demo;
    this.demoInit ??= (async () => {
      const passkey = await createSoftwarePasskey("paidmark.local");
      const r = await this.relay(this.d.contracts.accountFactory.contractId, "deploy_passkey_account", [
        scv.bytes(passkey.credentialId),
        scv.bytes(passkey.publicKey),
        scv.accountRules({ guardian: null, recoveryDelaySecs: 0, rpIdHash: await rpIdHash(DEMO_RP_ID), requireVerification: false }),
      ]);
      const account = r.returnValue as string;
      await this.topUp(account, toE7(PASSKEY_FUND_XLM));
      this.demo = { account, passkey };
      this.log(`created ephemeral demo payer passkey account ${account}`);
    })();
    await this.demoInit;
    return this.demo!;
  }

  private passkeySigner(p: SoftwarePasskey): PasskeyAuthSigner {
    return { kind: "passkey", sign: (payload) => signWithSoftwarePasskey(p, payload) };
  }

  /** Funds the external wallet on first use (Friendbot), so startup stays fast. */
  private async ensureExternalWallet(): Promise<Keypair> {
    if (!this.externalReady) {
      const ready = (async () => {
        const pub = this.external.publicKey();
        if (this.externalEphemeral || !(await this.accountExists(pub))) {
          await friendbotFund(pub);
          this.log(`${this.externalEphemeral ? "ephemeral " : ""}external wallet funded by Friendbot: ${pub}`);
        }
      })();
      this.externalReady = ready;
      ready.catch(() => {
        if (this.externalReady === ready) this.externalReady = null;
      });
    }
    await this.externalReady;
    return this.external;
  }

  /** One after the other, from the relayer channel. */
  private inOrder<T>(job: (source: Keypair) => Promise<T>): Promise<T> {
    return this.lock.run(() => withFreshSequence(() => job(this.channel)));
  }

  /** Beside other transactions, but after the earlier ones of `key`. */
  private beside<T>(key: string, job: (source: Keypair) => Promise<T>): Promise<T> {
    return this.lanes.run(key, (source) => withFreshSequence(() => job(source)));
  }

  /** Sponsor fee-bumped invocation. `ordered` ones come from the relayer channel. */
  private relay(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    signers: Record<string, AuthSigner> = {},
    ordered = false,
  ): Promise<InvokeResult> {
    const send = (source: Keypair) => this.chain.invoke({ source, feeBump: this.sponsor, contractId, method, args, signers });
    // The first argument is the invoice in most calls of the escrow.
    return ordered ? this.inOrder(send) : this.beside(args[0]?.toXdr("base64") ?? contractId, send);
  }

  /** Submits what a passkey or a wallet has signed. */
  private complete(p: Pending, sig: ExternalSignature): Promise<InvokeResult> {
    const send = (source: Keypair) => this.chain.completeInvoke(p.invocation, sig, source);
    // A new invoice takes the next id, and a counted income the next leaf of the tree.
    if (p.action === "create" || p.action === "income") return this.inOrder(send);
    return this.beside(p.invoiceId > 0 ? scv.u64(p.invoiceId).toXdr("base64") : p.signer, send);
  }

  /** Sends Testnet XLM settlement funds (not fees) from the sponsor. */
  private async topUp(to: string, amount: bigint): Promise<string> {
    await this.ensureSponsorXlm(amount);
    return this.give(TESTNET.nativeSac, to, amount);
  }

  /**
   * Test money from the sponsor. It only signs that it agrees; one of the sending accounts carries
   * the transfer, so visitors who need money at the same moment do not wait for each other.
   */
  private async give(token: string, to: string, amount: bigint): Promise<string> {
    const args = [scv.address(this.sponsor.publicKey()), scv.address(to), scv.i128(amount)];
    const signers = { [this.sponsor.publicKey()]: this.sponsor };
    return (await this.beside(to, (source) => this.chain.invoke({ source, feeBump: this.sponsor, contractId: token, method: "transfer", args, signers }))).hash;
  }

  /** What transfers on their way will still take from the sponsor's balance. */
  private readonly promised = { USDC: 0n, EURC: 0n };

  /** Sets `amount` aside for one visitor while `job` sends it. `others` is what was set aside before. */
  private async setAside<T>(code: "USDC" | "EURC", amount: bigint, job: (others: bigint) => Promise<T>): Promise<T> {
    const others = this.promised[code];
    this.promised[code] += amount;
    try {
      return await job(others);
    } finally {
      // Horizon shows the new balance a moment after the ledger has closed.
      setTimeout(() => (this.promised[code] -= amount), HORIZON_LAG_MS).unref();
    }
  }

  /**
   * Testnet only: refills the sponsor with a Friendbot merge (fresh keypair,
   * Friendbot, `accountMerge` into the sponsor) before `spend` would drop it
   * under the floor. Concurrent callers share one refill.
   */
  private async ensureSponsorXlm(spend: bigint): Promise<void> {
    const bal = await nativeBalanceStroops(this.sponsor.publicKey(), this.d.horizonUrl).catch(() => null);
    if (bal === null || bal >= spend + toE7(SPONSOR_FLOOR_XLM)) return;
    this.sponsorRefill ??= friendbotMergeInto(this.chain, this.sponsor.publicKey())
      .then((r) => this.log(`sponsor held ${fromE7(bal.toString(), 2)} XLM; refilled by Friendbot merge ${r.hash}`))
      .finally(() => {
        this.sponsorRefill = null;
      });
    await this.sponsorRefill;
  }

  /**
   * Keeps the demo payer passkey account able to pay `required` stroops of
   * XLM: below `required + 50 XLM` it is topped up to `required + 500 XLM`.
   */
  private async ensureDemoPayerXlm(account: string, required: bigint): Promise<string | null> {
    const bal = await this.xlmBalance(account);
    if (bal >= required + toE7(DEMO_PAYER_BUFFER_XLM)) return null;
    const need = required + toE7(DEMO_PAYER_TARGET_XLM) - bal;
    const hash = await this.topUp(account, need);
    this.log(`demo payer ${account} held ${fromE7(bal.toString(), 2)} XLM; topped up with ${fromE7(need.toString(), 2)} XLM (${hash})`);
    return hash;
  }

  escrowId(): string {
    return this.d.contracts.escrow.contractId;
  }

  private async readInvoice(id: number): Promise<InvoiceView> {
    try {
      const inv = (await this.chain.read<InvoiceJson>(this.escrowId(), "get_invoice", [scv.u64(id)])).value;
      return { ...inv, muxedAddress: deriveInvoiceAddress(this.escrowId(), id) };
    } catch (e) {
      if (e instanceof PaidmarkContractError && e.errorName === "InvoiceNotFound") {
        throw new HttpError(404, `invoice ${id} not found`, "InvoiceNotFound");
      }
      throw e;
    }
  }

  private async liveQuote(id: number, pay: string): Promise<FxQuoteJson> {
    return (await this.chain.read<FxQuoteJson>(this.escrowId(), "quote_invoice", [scv.u64(id), scv.symbol(pay)])).value;
  }

  /** Invoice and live quote in the token the client chose; the first token of the invoice without a choice. */
  private async forPayment(id: number, pay?: PaySymbol): Promise<{ inv: InvoiceView; quoted: Promise<FxQuoteJson> }> {
    const early = pay ? this.liveQuote(id, pay) : null;
    early?.catch(() => undefined);
    const inv = this.inPayToken(await this.readInvoice(id), pay);
    const quoted = early ?? this.liveQuote(id, inv.pay_symbol);
    quoted.catch(() => undefined);
    return { inv, quoted };
  }

  private inPayToken(inv: InvoiceView, pay?: string): InvoiceView {
    const view = pay ? paidIn(inv, pay) : inv;
    if (!view) throw new HttpError(400, `invoice ${inv.id} accepts ${acceptedSymbols(inv).join(" and ")}, not ${pay}`, "PayTokenNotAccepted");
    return view;
  }

  private async xlmBalance(holder: string): Promise<bigint> {
    return this.chain.tokenBalance(TESTNET.nativeSac, holder);
  }

  private async isPasskeyAccount(address: string): Promise<boolean> {
    if (!StrKey.isValidContract(address)) return false;
    try {
      await this.chain.read(address, "get_signer");
      return true;
    } catch {
      return false;
    }
  }

  /** Accounts that can answer a `prepare` step: passkey accounts, and classic accounts through their wallet. */
  private async canSign(address: string): Promise<boolean> {
    return StrKey.isValidEd25519PublicKey(address) || this.isPasskeyAccount(address);
  }

  private payTokenFor(pay: PaySymbol): string {
    return { XLM: this.d.references.nativeXlmSac, USDC: this.d.references.usdcSac, EURC: this.d.references.eurcSac ?? TESTNET.eurcSac }[pay];
  }

  /**
   * Makes sure `holder` can cover `amount` of the invoice's settlement
   * asset. XLM comes from the sponsor; USDC is bought by the sponsor on the
   * Testnet SDEX (up to 25 USDC per funding) and sent with a SAC transfer;
   * EURC comes from the sponsor's stock (up to 10 EURC per funding).
   */
  /** One top-up at a time per holder and token: a second caller waits, then sees the new balance. */
  private async ensureSettlementFunds(holder: string, inv: InvoiceView, amount: bigint): Promise<string | null> {
    const key = `${holder}:${inv.pay_token}`;
    for (let running; (running = this.toppingUp.get(key)); ) await running.catch(() => undefined);
    const p = this.topUpSettlementFunds(holder, inv, amount).finally(() => this.toppingUp.delete(key));
    this.toppingUp.set(key, p);
    return p;
  }

  private readonly toppingUp = new Map<string, Promise<string | null>>();

  private async topUpSettlementFunds(holder: string, inv: InvoiceView, amount: bigint): Promise<string | null> {
    const bal = await this.chain.tokenBalance(inv.pay_token, holder);
    if (bal >= amount) return null;
    if (inv.pay_symbol === "USDC" && inv.pay_token === this.d.references.usdcSac) {
      // The demo payer keeps a stock, so its next payments need no purchase first.
      const need = amount - bal;
      const stock = holder === this.demo?.account || holder === this.external.publicKey() ? DEMO_PAYER_USDC_STOCK_STROOPS : 0n;
      return this.sendDemoUsdc(holder, need + stock > DEMO_USDC_CAP_STROOPS ? need : need + stock);
    }
    if (inv.pay_symbol === "EURC" && inv.pay_token === this.payTokenFor("EURC")) return this.sendDemoEurc(holder, amount - bal);
    if (inv.pay_symbol !== "XLM") {
      throw new HttpError(409, `payer holds ${bal} ${inv.pay_symbol} stroops but needs ${amount}; the Testnet demo can only top up XLM, USDC and EURC`, "InsufficientFunds");
    }
    const need = amount - bal + toE7("5");
    return this.topUp(holder, need);
  }

  /** An account's classic USDC or EURC trustline balance in stroops, or null without a trustline. */
  private async creditLine(account: string, code: string): Promise<bigint | null> {
    const acct = await horizonAccount(this.d.horizonUrl, account);
    const line = acct?.balances.find((b) => b.asset_code === code && b.asset_issuer === testnetIssuerOf(code));
    return line ? amountToStroops(line.balance) : null;
  }

  /**
   * Signs and submits classic operations of `account`, in line with its other ones.
   * Sent like every contract call: the same envelope again after a dropped connection. Horizon's own
   * submission answers 504 after 30 seconds and may never have passed the transaction on.
   *
   * The sponsor only signs its operations and a sending account carries them. While a contract call
   * whose fee an account pays is on its way, nodes drop a classic transaction of that same account.
   */
  private async submitClassic(account: Keypair, build: (b: TransactionBuilder) => TransactionBuilder, coSigners: Keypair[] = []): Promise<string> {
    const send = async (source: Keypair) => {
      const acct = await this.chain.server.getAccount(source.publicKey());
      const tx = build(new TransactionBuilder(acct, { fee: "10000", networkPassphrase: this.d.networkPassphrase })).setTimeout(60).build();
      // The network refuses a signature that no operation asks for, and a sending account may carry the operations of others only.
      const acting = new Set([source.publicKey(), ...tx.operations.map((o) => o.source ?? source.publicKey())]);
      tx.sign(...[...new Set([source, account, ...coSigners])].filter((k) => acting.has(k.publicKey())));
      return sendAndConfirm(this.chain.server, tx);
    };
    return account === this.sponsor ? this.beside(account.publicKey(), send) : this.externalLock.run(() => withFreshSequence(() => send(account)));
  }

  /**
   * Live Testnet USDC for a `C...` payer: the sponsor opens its USDC
   * trustline if needed, buys the shortfall plus a 10 USDC buffer on the
   * SDEX (XLM to USDC, `pathPaymentStrictReceive` with a bounded `sendMax`,
   * capped at 25 USDC), then sends exactly `need` USDC to the payer through
   * the USDC SAC (contract accounts need no trustline, `G...` holders do).
   */
  private sendDemoUsdc(holder: string, need: bigint): Promise<string> {
    return this.setAside("USDC", need, (others) => this.sendUsdcBeside(others, holder, need));
  }

  private async sendUsdcBeside(others: bigint, holder: string, need: bigint): Promise<string> {
    let held = await this.creditLine(this.sponsor.publicKey(), "USDC");
    // Validates the 25 USDC cap before any transaction is sent.
    planUsdcPurchase(need, held ?? 0n);
    if (held === null) {
      this.usdcLine ??= this.submitClassic(this.sponsor, (b) => b.addOperation(Operation.changeTrust({ source: this.sponsor.publicKey(), asset: classicAsset("USDC") })))
        .then((hash) => this.log(`sponsor opened a Testnet USDC trustline (${hash})`))
        .finally(() => (this.usdcLine = null));
      await this.usdcLine;
      held = 0n;
    }
    const buy = planUsdcPurchase(need, held - others);
    if (buy > 0n) await this.buyUsdc(buy);
    const hash = await this.give(this.d.references.usdcSac, holder, need);
    this.log(`sent ${stroopsToAmount(need)} Testnet USDC to ${holder} (${hash})`);
    // Buy for the next visitors now, so nobody has to wait for it.
    if (held - others + buy - need < DEMO_USDC_LOW_STROOPS) {
      this.usdcStock ??= this.buyUsdc(USDC_PURCHASE_BUFFER_STROOPS)
        .catch((e) => this.warn(`no Testnet USDC bought for the next payment yet: ${errorMessage(e)}`))
        .finally(() => (this.usdcStock = null));
    }
    return hash;
  }

  private usdcLine: Promise<void> | null = null;
  private usdcStock: Promise<void> | null = null;

  /** Buys Testnet USDC for the sponsor on the SDEX. */
  private async buyUsdc(buy: bigint): Promise<void> {
    const destAmount = stroopsToAmount(buy);
    const q = new URLSearchParams({
      source_assets: "native",
      destination_asset_type: "credit_alphanum4",
      destination_asset_code: "USDC",
      destination_asset_issuer: TESTNET_USDC_ISSUER,
      destination_amount: destAmount,
    });
    const res = await horizonGet(`${this.d.horizonUrl}/paths/strict-receive?${q}`);
    if (!res.ok) throw new HttpError(502, `Horizon path search failed with HTTP ${res.status}`, "SdexNoPath");
    const body = (await res.json()) as { _embedded?: { records?: StrictReceivePath[] } };
    const best = cheapestXlmPath(body._embedded?.records ?? []);
    if (!best) throw new HttpError(502, `no XLM to USDC path on the Testnet SDEX for ${destAmount} USDC`, "SdexNoPath");
    const sendMax = boundedSendMax(best.source_amount);
    await this.ensureSponsorXlm(toE7(sendMax));
    const path = best.path.map((p) => (p.asset_type === "native" ? Asset.native() : new Asset(p.asset_code!, p.asset_issuer!)));
    const hash = await this.submitClassic(this.sponsor, (b) =>
      b.addOperation(
        Operation.pathPaymentStrictReceive({
          source: this.sponsor.publicKey(),
          sendAsset: Asset.native(),
          sendMax,
          destination: this.sponsor.publicKey(),
          destAsset: classicAsset("USDC"),
          destAmount,
          path,
        }),
      ),
    );
    this.log(`sponsor bought ${destAmount} Testnet USDC on the SDEX for at most ${sendMax} XLM (${hash})`);
  }

  /**
   * Testnet EURC for a payer, from the sponsor's stock. When the stock is too
   * low, what the demo studio has earned in EURC goes back to it first.
   */
  private async sendDemoEurc(holder: string, need: bigint): Promise<string> {
    if (need > DEMO_EURC_CAP_STROOPS) {
      throw new HttpError(409, `the demo pays at most ${stroopsToAmount(DEMO_EURC_CAP_STROOPS)} EURC for a visitor; use a smaller invoice or a wallet with Testnet EURC`, "EurcDemoCapExceeded");
    }
    return this.setAside("EURC", need, (others) => this.sendEurcBeside(others, holder, need));
  }

  private async sendEurcBeside(others: bigint, holder: string, need: bigint): Promise<string> {
    const stock = async (): Promise<bigint> => ((await this.creditLine(this.sponsor.publicKey(), "EURC")) ?? 0n) - others;
    if ((await stock()) < need) {
      await this.returnStudioEurc();
      if ((await stock()) < need) {
        throw new HttpError(
          409,
          "the demo has no test EURC left right now. Pay from a Stellar wallet that holds some (https://faucet.circle.com gives 20 Testnet EURC), or use an invoice in USDC",
          "TestEurcOut",
        );
      }
    }
    const hash = await this.give(this.payTokenFor("EURC"), holder, need);
    this.log(`sent ${stroopsToAmount(need)} Testnet EURC to ${holder} (${hash})`);
    // Collect for the next visitor now, so nobody has to wait for it.
    void this.keepEurcReady();
    return hash;
  }

  /** What {@link sendDemoEurc} can still pay out: the sponsor's EURC and what the demo studio would return to it. */
  private async demoEurcStock(): Promise<bigint> {
    const accounts = [this.sponsor, ...Object.values(this.studio)];
    const held = await Promise.all(accounts.map((kp) => this.creditLine(kp.publicKey(), "EURC").catch(() => null)));
    return held[0] === null ? 0n : held.reduce<bigint>((sum, b) => sum + (b ?? 0n), 0n);
  }

  /** Collects the demo studio's EURC when the sponsor's stock is low. Never fails: a payment tries again itself. */
  async keepEurcReady(): Promise<void> {
    try {
      const left = await this.creditLine(this.sponsor.publicKey(), "EURC");
      if (left !== null && left < DEMO_EURC_LOW_STROOPS) await this.returnStudioEurc();
    } catch (e) {
      this.warn(`the demo studio's EURC is not collected yet: ${errorMessage(e)}`);
    }
  }

  private studioReturn: Promise<void> | null = null;

  /** One collection at a time: two at once would both try to move the same balance. */
  private returnStudioEurc(): Promise<void> {
    this.studioReturn ??= this.collectStudioEurc().finally(() => (this.studioReturn = null));
    return this.studioReturn;
  }

  private async collectStudioEurc(): Promise<void> {
    if ((await this.creditLine(this.sponsor.publicKey(), "EURC")) === null) return;
    const held: { kp: Keypair; amount: bigint }[] = [];
    for (const kp of Object.values(this.studio)) {
      const amount = await this.creditLine(kp.publicKey(), "EURC").catch(() => null);
      if (amount) held.push({ kp, amount });
    }
    if (held.length === 0) return;
    const hash = await this.submitClassic(
      this.sponsor,
      (b) => {
        for (const { kp, amount } of held) {
          b.addOperation(Operation.payment({ source: kp.publicKey(), destination: this.sponsor.publicKey(), asset: classicAsset("EURC"), amount: stroopsToAmount(amount) }));
        }
        return b;
      },
      held.map((h) => h.kp),
    );
    this.log(`demo studio returned its Testnet EURC to the sponsor (${hash})`);
  }

  private purgePending(): void {
    const now = Date.now();
    for (const [k, v] of this.pending) if (v.expires < now) this.pending.delete(k);
  }

  /* ------------------------------------------------------------ */

  roles(): RoleKeys {
    const feeSponsor = this.sponsor.publicKey();
    const escrowArbiter = this.arbiter.publicKey();
    const recoveryGuardian = this.guardian.publicKey();
    return {
      roleSeparation: new Set([feeSponsor, escrowArbiter, recoveryGuardian]).size === 3,
      feeSponsor,
      escrowArbiter,
      recoveryGuardian,
      relayerChannel: this.channel.publicKey(),
    };
  }

  /** `home_domain` a classic account set on the ledger; null without one, or when it names no public host. */
  async homeDomain(account: string): Promise<string | null> {
    const domain = (await horizonAccount(this.d.horizonUrl, account))?.home_domain;
    return domain ? normalizeDomain(domain) : null;
  }

  health(): HealthInfo {
    const roles = this.roles();
    return {
      ok: true,
      protocolVersion: 30,
      network: "testnet",
      sponsorPublicKey: roles.feeSponsor,
      arbiterPublicKey: roles.escrowArbiter,
      guardianPublicKey: roles.recoveryGuardian,
      roleSeparation: roles.roleSeparation,
      roles,
      channelPublicKey: this.channel.publicKey(),
      demoPayerAccount: this.demo?.account ?? null,
      externalWalletAccount: this.external.publicKey(),
      contracts: {
        fxGuard: this.d.contracts.fxGuard.contractId,
        accountFactory: this.d.contracts.accountFactory.contractId,
        escrow: this.escrowId(),
        ...(this.d.contracts.income ? { income: this.d.contracts.income.contractId } : {}),
        passkeyAccountWasmHash: this.d.contracts.passkeyAccount.wasmHash,
        reflectorOracle: this.d.references.reflectorOracle,
        reflectorFiatOracle: this.d.references.reflectorFiatOracle,
        redstoneAdapter: this.d.references.redstoneAdapter,
        chainlinkProxy: this.d.references.chainlinkProxy,
        nativeXlmSac: this.d.references.nativeXlmSac,
        usdcSac: this.d.references.usdcSac,
        eurcSac: this.payTokenFor("EURC"),
        cctpTokenMessengerMinter: CCTP_STELLAR_TESTNET.tokenMessengerMinter,
        cctpMessageTransmitter: CCTP_STELLAR_TESTNET.messageTransmitter,
        cctpForwarder: CCTP_STELLAR_TESTNET.cctpForwarder,
      },
    };
  }

  state(): Promise<StateInfo> {
    const now = Date.now();
    if (this.stateCache && now - this.stateCache.at < STATE_CACHE_MS) return this.stateCache.value;
    const value = this.loadState();
    this.stateCache = { at: now, value };
    value.catch(() => {
      this.stateCache = null;
    });
    return value;
  }

  private async loadState(): Promise<StateInfo> {
    const [ledger, fx, stats] = await Promise.all([
      this.chain.latestLedger(),
      this.chain.read<FxHealthJson>(this.d.contracts.fxGuard.contractId, "health").then((r) => r.value),
      this.chain.read<EscrowStatsJson>(this.escrowId(), "get_stats").then((r) => r.value),
    ]);
    const next = Number(stats.next_invoice_id);
    const first = Math.max(1001, next - 24);
    // Newest 24 plus the recorded showcase invoices (#1001 to #1003), which
    // would otherwise drop out of the window as test runs add invoices.
    const recent = Array.from({ length: Math.max(0, next - first) }, (_, i) => next - 1 - i);
    const showcase = this.d.invoices.map((i) => i.invoiceId).filter((id) => id < first);
    const ids = [...recent, ...showcase];
    const invoices = (await this.invoicesOf(ids)).map((s) => s.invoice);
    const [sponsorBal, demoBal, demoEurc] = await Promise.all([
      horizonAccount(this.d.horizonUrl, this.sponsor.publicKey())
        .then((j) => j?.balances.find((b) => b.asset_type === "native")?.balance ?? null)
        .catch(() => null),
      this.demo ? this.xlmBalance(this.demo.account).then(String).catch(() => null) : Promise.resolve(null),
      this.demoEurcStock(),
    ]);
    const { deployedAt, deployer, contracts, references, accounts, proofs, setupTransactions, config, passkeyPreview, rpIdPinning, ttl } = this.d;
    const { roleSeparation, usdcShowcase, guardianRecovery, unallocatedRefund, requote, anchor, cctp } = this.d;
    return {
      network: "testnet",
      ledger,
      fx,
      stats,
      invoices,
      sponsor: {
        publicKey: this.sponsor.publicKey(),
        xlmBalance: sponsorBal,
        active: sponsorBal !== null && Number(sponsorBal) > MIN_SPONSOR_XLM,
      },
      demoEurcStroops: demoEurc.toString(),
      roles: this.roles(),
      demoPayer: { account: this.demo?.account ?? null, xlmBalanceStroops: demoBal },
      externalWallet: { account: this.external.publicKey() },
      demoStudio: this.studioAccounts(),
      apiCreator: this.channel.publicKey(),
      deployment: {
        deployedAt,
        deployer,
        contracts,
        references,
        accounts,
        proofs,
        setupTransactions,
        config,
        passkeyPreview,
        rpIdPinning,
        ttl,
        roleSeparation,
        usdcShowcase,
        guardianRecovery,
        unallocatedRefund,
        requote,
        anchor,
        cctp,
        invoices: this.d.invoices,
      },
      fetchedAt: new Date().toISOString(),
    };
  }

  async quote(currency: "EUR" | "USD", amount: string, pay: PaySymbol) {
    const problem = payProblem(currency, pay);
    if (problem) throw new HttpError(400, problem, "UnsupportedPair");
    const r = await this.chain.read<FxQuoteJson>(this.d.contracts.fxGuard.contractId, "quote_settlement", [
      scv.symbol(CURRENCY_SYMBOL[currency]),
      scv.i128(toE7(amount)),
      scv.symbol(pay),
    ]);
    return { ...r.value, currency, cpuInstructions: r.cpuInstructions };
  }

  async getInvoice(id: number): Promise<InvoiceDetail> {
    const invoice = await this.readInvoice(id);
    const receipts = (await this.chain.read<MilestoneReceiptJson[]>(this.escrowId(), "get_receipts", [scv.u64(id)])).value;
    let liveQuote: FxQuoteJson | null = null;
    let liveQuoteError: string | null = null;
    const liveQuotes: Record<string, FxQuoteJson> = {};
    if (invoice.status === "Draft") {
      await Promise.all(
        acceptedSymbols(invoice).map(async (symbol) => {
          try {
            liveQuotes[symbol] = await this.liveQuote(id, symbol);
          } catch (e) {
            if (symbol === invoice.pay_symbol) liveQuoteError = contractErrorName(e);
          }
        }),
      );
      liveQuote = liveQuotes[invoice.pay_symbol] ?? null;
    }
    const txs = this.txLog.get(id) ?? { funding: null, releases: {} };
    const [milestoneReview, heldShares] = await Promise.all([this.readReview(id), invoice.status === "Draft" || invoice.status === "Funded" ? [] : this.readHeldShares(id)]);
    return { invoice, receipts, liveQuote, liveQuoteError, liveQuotes, txs: { funding: txs.funding, releases: { ...txs.releases } }, milestoneReview, heldShares };
  }

  private async readHeldShares(id: number): Promise<HeldShareJson[]> {
    return (await this.chain.read<HeldShareJson[]>(this.escrowId(), "get_held_shares", [scv.u64(id)])).value;
  }

  /** Pays a recipient the shares it could not receive before. Anyone may ask: `claim_held_share` pays only the recipient. */
  async claimHeldShare(id: number, recipient: string): Promise<ClaimHeldShareResult> {
    const inv = await this.readInvoice(id);
    if (!inv.splits.some((s) => s.recipient === recipient)) throw new HttpError(404, `${recipient} is not a recipient of invoice ${id}`, "NothingHeld");
    const args = [scv.address(recipient), scv.address(inv.pay_token)];
    try {
      await this.chain.read(this.escrowId(), "claim_held_share", args);
    } catch (e) {
      if (!(e instanceof PaidmarkContractError)) throw e;
      const name = contractErrorName(e);
      throw new HttpError(
        422,
        name === "NothingHeld" ? `nothing is waiting for ${recipient}` : `${recipient} still cannot receive ${inv.pay_symbol}. A G... account needs a ${inv.pay_symbol} trustline first.`,
        name === "NothingHeld" ? name : "RecipientCannotReceive",
      );
    }
    const r = await this.relay(this.escrowId(), "claim_held_share", args, {});
    this.stateCache = null;
    return { invoiceId: id, recipient, paySymbol: inv.pay_symbol, paidStroops: String(r.returnValue), txHash: r.hash, tx: txInfo(r) };
  }

  /** Contractor review state per milestone; null on an escrow without `get_milestone_review`. */
  async readReview(id: number): Promise<MilestoneReviewJson[] | null> {
    try {
      const v = (await this.chain.read<MilestoneReviewJson[]>(this.escrowId(), "get_milestone_review", [scv.u64(id)])).value;
      return Array.isArray(v)
        ? v.map((r) => ({
            milestone_index: Number(r.milestone_index),
            released: Boolean(r.released),
            delivered_at: String(r.delivered_at),
            review_ends_at: String(r.review_ends_at),
            disputed: Boolean(r.disputed),
            disputed_at: String(r.disputed_at ?? "0"),
            dispute_timeout_at: String(r.dispute_timeout_at ?? "0"),
            file_hash: r.file_hash ?? null,
            key_hash: r.key_hash ?? null,
            pieces_root: r.pieces_root ?? null,
            file_key: r.file_key ?? null,
            award_bps: r.award_bps ?? null,
            awarded_at: String(r.awarded_at ?? "0"),
            opened_at: String(r.opened_at ?? "0"),
            award_ends_at: String(r.award_ends_at ?? "0"),
            award_confirm: r.award_confirm ?? null,
            payer_offer: r.payer_offer ?? null,
            contractor_offer: r.contractor_offer ?? null,
            payer_sealed: r.payer_sealed ?? null,
            contractor_sealed: r.contractor_sealed ?? null,
          }))
        : null;
    } catch (e) {
      console.warn(`[api] milestone review read failed: ${errorMessage(e)}`);
      return null;
    }
  }

  /** The recovery guardian's Ed25519 seed keys the guardian recovery codes. */
  private recoveryCode(accountId: string): string {
    return recoveryCodeFor(this.guardian.rawSecretKey(), accountId);
  }

  async deployPasskey(input: DeployPasskeyInput): Promise<DeployPasskeyResult> {
    const credentialId = hexToBytes(input.credentialIdHex);
    const publicKey = hexToBytes(input.publicKeyHex65);
    const pinned = input.rpId ? await rpIdHash(input.rpId) : null;
    const rpIdHashHex = pinned ? bytesToHex(pinned) : null;
    const guardianPub = this.guardian.publicKey();
    const guardian = input.guardian ?? (input.enableGuardian ? guardianPub : null);
    const factory = this.d.contracts.accountFactory.contractId;
    const recoveryDelaySecs = guardian ? (input.recoveryDelaySecs ?? RECOVERY_DELAY_SECS) : 0;
    const requireVerification = input.requireVerification ?? false;
    // The factory salt binds the key and every rule, so a lookup only matches
    // an account that was opened with exactly these.
    const identity = [scv.bytes(credentialId), scv.bytes(publicKey), scv.accountRules({ guardian, recoveryDelaySecs, rpIdHash: pinned, requireVerification })];
    const [existing, predicted] = await Promise.all([
      this.chain.read<string | null>(factory, "get_account", identity).then((r) => r.value),
      this.chain.read<string>(factory, "predict_address", identity).then((r) => r.value),
    ]);
    if (existing) {
      const info = await this.getPasskey(existing);
      // Defense in depth: refuse to hand back an account whose on-chain
      // guardian or RP ID pin is not what the caller asked for.
      const wantRp = rpIdHashHex?.toLowerCase() ?? null;
      const haveRp = info.rpIdHashHex?.toLowerCase() ?? null;
      if (info.guardian !== guardian || haveRp !== wantRp || info.recoveryDelaySecs !== recoveryDelaySecs || info.requireVerification !== requireVerification) {
        throw new HttpError(
          409,
          `an account already exists at ${existing}, but not with the rules asked for (guardian ${info.guardian ?? "none"}, wait ${info.recoveryDelaySecs} s, RP ID hash ${haveRp ?? "none"}, verification ${info.requireVerification ? "required" : "optional"})`,
          "AccountParamsMismatch",
        );
      }
      // Credential ids and public keys are public on-chain, so a recovery
      // code is never handed out for an account this call did not create.
      return {
        accountAddress: existing,
        alreadyExisted: true,
        rpIdHashHex: info.rpIdHashHex,
        guardian: info.guardian,
        guardianIsApiGuardian: info.guardianIsApiGuardian,
        recoveryCode: null,
        tx: null,
        txHash: null,
        feeSponsoredStroops: null,
        fundingTxHash: null,
        fundedXlm: null,
      };
    }
    // The address is known before the account exists and can already hold tokens, so
    // the test money travels in the same ledger as the deployment.
    const [r, money] = await Promise.all([
      this.relay(factory, "deploy_passkey_account", identity),
      this.startingMoney(predicted, input),
    ]);
    const accountAddress = r.returnValue as string;
    if (accountAddress !== predicted) throw new Error(`factory deployed ${accountAddress}, not the predicted ${predicted}`);
    this.stateCache = null;
    const managed = guardian === guardianPub;
    return {
      accountAddress,
      alreadyExisted: false,
      rpIdHashHex,
      guardian,
      guardianIsApiGuardian: managed,
      recoveryCode: managed ? this.recoveryCode(accountAddress) : null,
      tx: txInfo(r),
      txHash: r.hash,
      feeSponsoredStroops: r.feeChargedStroops,
      fundingTxHash: money.txHash,
      fundedXlm: money.xlm,
    };
  }

  /**
   * Test money of a new account: what the open invoice `payInvoiceId` costs, so its payment can
   * follow at once, or else Testnet XLM. A failed invoice top-up is left to `fundPrepare`.
   */
  private async startingMoney(account: string, input: DeployPasskeyInput): Promise<{ txHash: string | null; xlm: string | null }> {
    if (input.payInvoiceId !== undefined) {
      try {
        const { inv, quoted } = await this.forPayment(input.payInvoiceId, input.payWith);
        const quote = await quoted;
        if (inv.status === "Draft" && !inv.payer && withinDemoFundingCap(inv.invoice_currency, inv.invoice_amount_e7)) {
          // The rate may move before the payment is signed; 2% more keeps the balance sufficient.
          return { txHash: await this.ensureSettlementFunds(account, inv, (BigInt(quote.pay_amount_stroops) * 102n) / 100n), xlm: null };
        }
      } catch (e) {
        this.warn(`test money for invoice ${input.payInvoiceId} not sent with the new account: ${errorMessage(e)}`);
        return { txHash: null, xlm: null };
      }
    }
    return input.fundTestXlm ? { txHash: await this.topUp(account, toE7(PASSKEY_FUND_XLM)), xlm: PASSKEY_FUND_XLM } : { txHash: null, xlm: null };
  }

  async getPasskey(accountId: string): Promise<PasskeyAccountInfo> {
    let signer: {
      credential_id: string;
      public_key: string;
      rp_id_hash: string | null;
      guardian: string | null;
      auth_count: number;
      rotation_count: number;
      created_ledger: number;
      recovery_delay_secs?: number;
      require_verification?: boolean;
    };
    let recovery: { credential_id: string; public_key: string; ready_at: string } | null;
    try {
      signer = (await this.chain.read<typeof signer>(accountId, "get_signer")).value;
      // An account of an earlier release has no waiting time, and no such function.
      recovery = signer.recovery_delay_secs === undefined ? null : (await this.chain.read<typeof recovery>(accountId, "get_recovery")).value;
    } catch (e) {
      throw new HttpError(404, `${accountId} is not a deployed paidmark-passkey-account (${contractErrorName(e)})`, "PasskeyAccountNotFound");
    }
    return {
      accountId,
      credentialIdHex: signer.credential_id,
      publicKeyHex: signer.public_key,
      rpIdHashHex: signer.rp_id_hash ?? null,
      guardian: signer.guardian ?? null,
      guardianIsApiGuardian: signer.guardian === this.guardian.publicKey(),
      recoveryDelaySecs: Number(signer.recovery_delay_secs ?? 0),
      requireVerification: signer.require_verification ?? false,
      recovery: recovery && { credentialIdHex: recovery.credential_id, publicKeyHex: recovery.public_key, readyAt: Number(recovery.ready_at) },
      authCount: Number(signer.auth_count),
      rotationCount: Number(signer.rotation_count),
      createdLedger: Number(signer.created_ledger),
    };
  }

  /**
   * CAP-71 guardian recovery of a lost passkey, first half: proposes another
   * one for the same `C...` account. The API's guardian key signs as the
   * registered delegate, and the account accepts it for this call only. The
   * new key waits for the account's delay, in which the old one can stop it.
   */
  async recoverPasskey(input: RecoverPasskeyInput): Promise<RecoverPasskeyResult> {
    const info = await this.getPasskey(input.accountId);
    if (!info.guardian) {
      throw new HttpError(409, `${input.accountId} has no recovery guardian; only its current passkey can replace itself`, "NoGuardian");
    }
    if (!info.guardianIsApiGuardian) {
      throw new HttpError(403, `${input.accountId} is guarded by ${info.guardian}, not by this API's recovery guardian; that guardian has to propose the new key`, "GuardianNotManaged");
    }
    if (!verifyRecoveryCode(this.guardian.rawSecretKey(), input.accountId, input.recoveryCode)) {
      throw new HttpError(403, "recovery code does not match this account", "InvalidRecoveryCode");
    }
    if (input.newRpId && info.rpIdHashHex) {
      const want = bytesToHex(await rpIdHash(input.newRpId));
      if (want !== info.rpIdHashHex.toLowerCase()) {
        throw new HttpError(400, `the account is pinned to another RP ID than ${input.newRpId}; the replacement passkey must belong to the same relying party`, "RpIdMismatch");
      }
    }
    const newCredentialId = input.newCredentialId.toLowerCase();
    const newPublicKey = input.newPublicKey.toLowerCase();
    if (newPublicKey === info.publicKeyHex.toLowerCase()) {
      throw new HttpError(400, "the replacement public key equals the current one", "SameKey");
    }
    const guardianSigner: DelegatesAuthSigner = { kind: "delegates", delegates: [this.guardian] };
    let r: InvokeResult;
    try {
      r = await this.relay(
        input.accountId,
        "propose_recovery",
        [scv.bytes(hexToBytes(newCredentialId)), scv.bytes(hexToBytes(newPublicKey))],
        { [input.accountId]: guardianSigner },
      );
    } catch (e) {
      throw new HttpError(422, `the account refused the proposal: ${contractErrorName(e)}`, "RecoveryFailed");
    }
    this.log(`CAP-71 guardian proposed a new passkey for ${input.accountId} (${r.hash})`);
    return {
      accountId: input.accountId,
      newCredentialId,
      newPublicKey,
      oldCredentialId: info.credentialIdHex,
      guardian: info.guardian,
      readyAt: Number(r.returnValue),
      waitSecs: info.recoveryDelaySecs,
      txHash: r.hash,
      tx: txInfo(r),
    };
  }

  /** The second half, open to anyone once the wait is over: `finish_recovery` puts the proposed passkey on the account. */
  async finishRecovery(accountId: string): Promise<FinishRecoveryResult> {
    const { recovery } = await this.getPasskey(accountId);
    if (!recovery) throw new HttpError(409, "nobody proposed a new key for this account", "RecoveryNotReady");
    let r: InvokeResult;
    try {
      r = await this.relay(accountId, "finish_recovery", []);
    } catch (e) {
      const name = contractErrorName(e);
      if (name === "RecoveryNotReady") throw new HttpError(409, `the new key takes over at ${new Date(recovery.readyAt * 1000).toISOString()}; until then the old one can stop it`, name);
      throw e;
    }
    const after = r.returnValue as { rotation_count?: number } | null;
    this.log(`the proposed passkey took over ${accountId} (${r.hash})`);
    return { accountId, newCredentialId: recovery.credentialIdHex, rotationCount: Number(after?.rotation_count ?? 1), txHash: r.hash, tx: txInfo(r) };
  }

  prepareCancelRecovery(accountId: string): Promise<PrepareInfo> {
    return this.prepare("cancel-recovery", 0, accountId, "cancel_recovery", [], { label: "cancel_recovery", contractId: accountId });
  }

  async verifyPasskey(input: { accountAddress?: string; publicKeyHex65?: string; rpId?: string; challengeHex32: string } & WebAuthnSigDataJson) {
    const sig = sigDataFromJson(input);
    const challenge = hexToBytes(input.challengeHex32);
    const sigVal = buildWebAuthnSigScVal(sig);
    try {
      if (input.accountAddress) {
        const r = await this.chain.read<boolean>(input.accountAddress, "verify_assertion_preview", [scv.bytes(challenge), sigVal]);
        return { verified: r.value === true, cpuInstructions: r.cpuInstructions, method: "paidmark-passkey-account.verify_assertion_preview", contractId: input.accountAddress };
      }
      const factory = this.d.contracts.accountFactory.contractId;
      const r = await this.chain.read<boolean>(factory, "verify_assertion", [
        scv.bytes(hexToBytes(input.publicKeyHex65!)),
        scv.bytes(challenge),
        sigVal,
        scv.option(input.rpId ? scv.bytes(await rpIdHash(input.rpId)) : null),
      ]);
      return { verified: r.value === true, cpuInstructions: r.cpuInstructions, method: "paidmark-account-factory.verify_assertion", contractId: factory };
    } catch (e) {
      throw new HttpError(422, `on-chain verification rejected the assertion: ${contractErrorName(e)}`, "VerificationFailed");
    }
  }

  async createInvoice(input: CreateInvoiceInput) {
    const r = await this.relay(this.escrowId(), "create_invoice", await this.invoiceArgs(this.channel.publicKey(), input), {}, true);
    const invoiceId = Number(r.returnValue);
    this.stateCache = null;
    return {
      invoiceId,
      muxedAddress: deriveInvoiceAddress(this.escrowId(), invoiceId),
      txHash: r.hash,
      tx: txInfo(r),
      quote: await this.liveQuote(invoiceId, input.pay),
      // Only ever returned here, to the caller that created the invoice.
      cancelCode: deriveCancelCode(this.channel.rawSecretKey(), invoiceId),
    };
  }

  /** Default split when the caller sends none, to the demo studio: 80% contractor, 15% tax vault, 5% studio ops. */
  defaultSplits(): { recipient: string; bps: number }[] {
    const a = this.studioAccounts();
    return [
      { recipient: a.contractor, bps: 8000 },
      { recipient: a.taxVault, bps: 1500 },
      { recipient: a.studioOps, bps: 500 },
    ];
  }

  /**
   * True when `recipient` can receive the asset: any `C...` contract, or an open
   * `G...` account, which for USDC and EURC also holds a trustline to Circle's Testnet asset.
   */
  async canReceive(recipient: string, code: string): Promise<boolean> {
    if (StrKey.isValidContract(recipient)) return true;
    const j = await horizonAccount(this.d.horizonUrl, recipient);
    if (!j) return false;
    if (code === "XLM") return true;
    return j.balances.some((b) => b.asset_code === code && b.asset_issuer === testnetIssuerOf(code));
  }

  /** Validated `create_invoice` arguments with `creator` as the invoice's on-chain creator. */
  private async invoiceArgs(creator: string, input: CreateInvoiceInput): Promise<xdr.ScVal[]> {
    const msErr = validateBps(input.milestones.map((m) => m.bps));
    if (msErr) throw new HttpError(400, `milestones: ${msErr}`);
    const problem = payProblem(input.currency, input.pay);
    if (problem) throw new HttpError(400, problem, "UnsupportedPair");
    if (!input.splits) await this.ensureStudio();
    const splits = input.splits ?? this.defaultSplits();
    const spErr = validateBps(splits.map((s) => s.bps));
    if (spErr) throw new HttpError(400, `splits: ${spErr}`);
    if (new Set(splits.map((s) => s.recipient)).size !== splits.length) throw new HttpError(400, "splits: duplicate recipient");
    // A release pays every recipient in one atomic call, so one recipient that cannot
    // receive the asset would block every milestone of the invoice.
    if (input.splits) {
      for (const s of splits) {
        if (await this.canReceive(s.recipient, input.pay)) continue;
        if (input.pay === "XLM") {
          throw new HttpError(400, `splits: ${s.recipient} is not open on Stellar Testnet yet, so a release could not pay it; fund it with Friendbot first or use a C... account`, "RecipientNotOpen");
        }
        throw new HttpError(400, `splits: ${s.recipient} has no Circle Testnet ${input.pay} trustline, so a ${input.pay} release could not pay it; use a C... account or a G... account with a ${input.pay} trustline`, "RecipientNoTrustline");
      }
    }
    // The demo studio has a demo arbiter. Any other invoice names its own, or nobody decides but the two sides.
    const arbiter = input.arbiter ?? (input.splits ? null : this.arbiter.publicKey());
    if (input.arbiter) {
      if ([creator, input.payer, ...splits.map((s) => s.recipient)].includes(input.arbiter)) {
        throw new HttpError(400, "arbiter: must not be the seller, the client or anyone who gets paid by this invoice", "ArbiterIsParty");
      }
      if (!(await this.canSign(input.arbiter))) throw new HttpError(400, `arbiter: ${input.arbiter} is neither an open Stellar account nor a passkey account, so it could not decide a dispute`, "ArbiterCannotSign");
    }
    const others = await this.otherTokens(input, splits);
    const now = Math.floor(Date.now() / 1000);
    const expiry = now + input.expiryDays * 86_400;
    return [
      scv.address(creator),
      scv.option(input.payer ? scv.address(input.payer) : null),
      scv.string(input.reference),
      scv.symbol(CURRENCY_SYMBOL[input.currency]),
      scv.i128(toE7(input.amount)),
      scv.address(this.payTokenFor(input.pay)),
      scv.symbol(input.pay),
      scv.vec(others.map((s) => scv.symbol(s))),
      scv.u32(input.slippageBps),
      scv.u64(expiry),
      scv.vec(input.milestones.map((m) => scv.struct({ label: scv.string(m.label), bps: scv.u32(m.bps) }))),
      scv.vec(splits.map((s) => scv.struct({ recipient: scv.address(s.recipient), bps: scv.u32(s.bps) }))),
      disputeTerms(arbiter, input.decisionHours, input.undecidedBps),
      dateTerms(input, now),
      scv.option(input.documentHash ? scv.bytes(hexToBytes(input.documentHash)) : null),
    ];
  }

  /**
   * The further tokens the client may pay in. Named by the seller they must all
   * work; without a choice a euro invoice takes EURC and USDC, as far as everyone
   * paid by it can receive both and there is a price for both.
   */
  private async otherTokens(input: CreateInvoiceInput, splits: { recipient: string }[]): Promise<PaySymbol[]> {
    const chosen = input.alsoAccept !== undefined;
    const wanted = chosen ? [...new Set(input.alsoAccept)].filter((s) => s !== input.pay) : input.currency === "EUR" && input.pay !== "XLM" ? [input.pay === "EURC" ? ("USDC" as const) : ("EURC" as const)] : [];
    const usable = await Promise.all(
      wanted.map(async (pay) => {
        try {
          const [, stuck] = await Promise.all([this.quote(input.currency, input.amount, pay), this.cannotReceive(input.splits ? splits : [], pay)]);
          if (stuck) throw new HttpError(400, `alsoAccept: ${stuck} could not be paid in ${pay}; it needs a Circle Testnet ${pay} trustline first`, "RecipientNoTrustline");
          return true;
        } catch (e) {
          if (chosen) throw e;
          this.log(`new invoice accepts ${input.pay} only, not ${pay}: ${errorMessage(e)}`);
          return false;
        }
      }),
    );
    return wanted.filter((_, i) => usable[i]);
  }

  private async cannotReceive(splits: { recipient: string }[], pay: PaySymbol): Promise<string | null> {
    for (const s of splits) if (!(await this.canReceive(s.recipient, pay))) return s.recipient;
    return null;
  }

  /**
   * Passkey seller identity, step 1: simulates `create_invoice` with the
   * studio's own passkey account as `creator` and returns the 32-byte auth
   * payload its passkey signs (`creator.require_auth()`). The relayer is the
   * inner source and the sponsor fee-bumps, so the seller pays 0 XLM.
   */
  async prepareCreate(input: PrepareCreateInput): Promise<SellerPrepareInfo> {
    if (!(await this.isPasskeyAccount(input.creatorAccount))) {
      throw new HttpError(400, "creatorAccount must be a deployed paidmark-passkey-account (C...)", "CreatorNotPasskey");
    }
    const args = await this.invoiceArgs(input.creatorAccount, input);
    const next = await this.chain
      .read<EscrowStatsJson>(this.escrowId(), "get_stats")
      .then((r) => String(r.value.next_invoice_id))
      .catch(() => "next");
    return this.sellerPrepare(await this.prepare("create", 0, input.creatorAccount, "create_invoice", args, { label: `create_invoice(#${next}, creator ${input.creatorAccount})` }));
  }

  /** Passkey seller identity, step 2: attaches the creator's assertion and submits the fee-bumped `create_invoice`. */
  async submitCreate(prepareId: string, sigJson: WebAuthnSigDataJson): Promise<SubmitCreateResult> {
    const p = this.takePending(prepareId, "create");
    const r = await this.complete(p, sigDataFromJson(sigJson));
    const invoiceId = Number(r.returnValue);
    this.stateCache = null;
    this.log(`passkey seller ${p.signer} created invoice #${invoiceId} (${r.hash})`);
    return {
      invoiceId,
      muxedAddress: deriveInvoiceAddress(this.escrowId(), invoiceId),
      creator: p.signer,
      txHash: r.hash,
      tx: txInfo(r),
      quote: await this.liveQuote(invoiceId, (await this.readInvoice(invoiceId)).pay_symbol),
    };
  }

  /**
   * Passkey seller cancel, step 1: `cancel_invoice` needs
   * `invoice.creator.require_auth()`, so an invoice whose creator is a
   * passkey account is cancelled by that passkey (no cancel code involved).
   */
  async prepareCancel(id: number): Promise<SellerPrepareInfo> {
    const inv = await this.readInvoice(id);
    if (!(await this.isPasskeyAccount(inv.creator))) {
      throw new HttpError(
        409,
        `invoice ${id} was created by ${inv.creator}, which is not a passkey account; invoices created by the demo relayer cancel with their cancelCode`,
        "CreatorNotPasskey",
      );
    }
    if (inv.status === "Completed" || inv.status === "Refunded") {
      throw new HttpError(409, `invoice ${id} is ${inv.status}; only open invoices can be cancelled`, "InvalidInvoiceState");
    }
    return this.sellerPrepare(await this.prepare("cancel", id, inv.creator, "cancel_invoice", [scv.u64(id)]));
  }

  /** Passkey seller cancel, step 2: submits the creator-signed, fee-bumped `cancel_invoice`. */
  async submitCancel(id: number, prepareId: string, sigJson: WebAuthnSigDataJson): Promise<CancelResult> {
    const p = this.takePending(prepareId, "cancel", id);
    const inv = await this.readInvoice(id);
    const r = await this.complete(p, sigDataFromJson(sigJson));
    this.stateCache = null;
    this.log(`passkey seller ${p.signer} cancelled invoice #${id} (${r.hash})`);
    return {
      invoiceId: id,
      txHash: r.hash,
      tx: txInfo(r),
      refundedStroops: String(r.returnValue ?? "0"),
      payer: inv.payer,
      status: "Refunded",
      authorizedBy: "creator-passkey",
    };
  }

  /** 409 unless the invoice is an unpaid draft that has not expired, the only state `requote_invoice` accepts. */
  private assertRequotable(id: number, inv: { status: string; expiry_ts: string | number }): void {
    if (inv.status !== "Draft") throw new HttpError(409, `invoice ${id} is ${inv.status}; only an unpaid invoice can take a new rate`, "InvalidInvoiceState");
    if (Date.now() / 1000 > Number(inv.expiry_ts)) throw new HttpError(409, `invoice ${id} has expired; create a new one`, "InvalidInvoiceState");
  }

  private requoteResult(id: number, inv: { pay_symbol: string; quoted_pay_amount_stroops: string }, r: InvokeResult, authorizedBy: RequoteResult["authorizedBy"]): RequoteResult {
    const quote = r.returnValue as Pick<FxQuoteJson, "pay_amount_stroops" | "fx_rate_e7">;
    this.stateCache = null;
    return {
      invoiceId: id,
      txHash: r.hash,
      tx: txInfo(r),
      paySymbol: inv.pay_symbol,
      previousPayAmountStroops: String(inv.quoted_pay_amount_stroops),
      quotedPayAmountStroops: String(quote.pay_amount_stroops),
      quotedFxRateE7: String(quote.fx_rate_e7),
      authorizedBy,
    };
  }

  /**
   * Passkey seller requote, step 1: `requote_invoice` replaces the creation
   * quote of an unpaid invoice with the live one, so it stays payable after
   * the settlement asset moved past the slippage guard.
   */
  async prepareRequote(id: number): Promise<SellerPrepareInfo> {
    const inv = await this.readInvoice(id);
    if (!(await this.isPasskeyAccount(inv.creator))) {
      throw new HttpError(
        409,
        `invoice ${id} was created by ${inv.creator}, which is not a passkey account; invoices created by the demo relayer requote with their cancelCode`,
        "CreatorNotPasskey",
      );
    }
    this.assertRequotable(id, inv);
    return this.sellerPrepare(await this.prepare("requote", id, inv.creator, "requote_invoice", [scv.u64(id)]));
  }

  /** Passkey seller requote, step 2: submits the creator-signed, fee-bumped `requote_invoice`. */
  async submitRequote(id: number, prepareId: string, sigJson: WebAuthnSigDataJson): Promise<RequoteResult> {
    const p = this.takePending(prepareId, "requote", id);
    const inv = await this.readInvoice(id);
    const r = await this.complete(p, sigDataFromJson(sigJson));
    this.log(`passkey seller ${p.signer} requoted invoice #${id} (${r.hash})`);
    return this.requoteResult(id, inv, r, "creator-passkey");
  }

  private sellerPrepare(p: PrepareInfo): SellerPrepareInfo {
    return { ...p, prepareId: p.requestId, challengeBase64Url: Buffer.from(hexToBytes(p.challengeHex32)).toString("base64url") };
  }

  /**
   * Takes a pending seller action out of the map. A request id prepared for
   * another action or invoice is refused (409) and stays usable.
   */
  private takePending(prepareId: string, action: "create" | "cancel" | "requote" | "cashout", invoiceId?: number): Pending {
    this.purgePending();
    const p = this.pending.get(prepareId);
    if (!p) throw new HttpError(404, "unknown or expired prepare id", "RequestExpired");
    if (p.action !== action || (invoiceId !== undefined && p.invoiceId !== invoiceId)) {
      throw new HttpError(409, `prepare id ${prepareId} was issued for ${p.action} of invoice ${p.invoiceId || "(new)"}, not ${action}${invoiceId !== undefined ? ` of invoice ${invoiceId}` : ""}`, "PrepareMismatch");
    }
    this.pending.delete(prepareId);
    return p;
  }

  async fundDemo(id: number, payWith?: PaySymbol) {
    const { inv, quoted } = await this.forPayment(id, payWith);
    if (inv.status !== "Draft") throw new HttpError(409, `invoice ${id} is ${inv.status}, not Draft`, "InvalidInvoiceState");
    // Checked before the demo payer is set up or topped up, so an oversized invoice costs the sponsor nothing.
    assertDemoFundingCap(inv);
    const demo = await this.ensureDemoPayer();
    if (inv.payer && inv.payer !== demo.account) {
      throw new HttpError(409, `invoice ${id} is bound to payer ${inv.payer}; pay with that passkey instead`, "Unauthorized");
    }
    const w = deriveInvoiceAddress(this.escrowId(), id);
    let topUpTxHash: string | null = null;
    const pay = async (quote: FxQuoteJson): Promise<InvokeResult> => {
      const amount = BigInt(quote.pay_amount_stroops);
      const topUp =
        inv.pay_symbol === "XLM"
          ? await this.ensureDemoPayerXlm(demo.account, amount)
          : await this.ensureSettlementFunds(demo.account, inv, amount);
      topUpTxHash = topUp ?? topUpTxHash;
      return this.relay(
        this.escrowId(),
        "deposit_for_invoice",
        [scv.address(demo.account), scv.address(w), scv.i128(amount), scv.symbol(inv.pay_symbol)],
        { [demo.account]: this.passkeySigner(demo.passkey) },
      );
    };
    // The feeds publish every 5 minutes. When a new price lands between the
    // quote and the payment, the quoted amount is a few stroops short: pay the new one.
    const r = await pay(await quoted).catch(async (e: unknown) => {
      if (contractErrorName(e) !== "AmountTooLow") throw e;
      return pay(await this.liveQuote(id, inv.pay_symbol));
    });
    const after = r.returnValue as InvoiceJson;
    this.noteTx(id, "funding", r.hash);
    this.stateCache = null;
    if (inv.pay_symbol === "USDC") {
      // Restock after the answer went out, so the next payment does not wait for a purchase.
      void this.ensureSettlementFunds(demo.account, inv, DEMO_PAYER_USDC_LOW_STROOPS).catch((e: unknown) => this.warn(`demo payer restock failed: ${errorMessage(e)}`));
    }
    return {
      txHash: r.hash,
      tx: txInfo(r),
      muxedAddress: w,
      fundedStroops: after.funded_amount,
      lockedRate: after.locked_fx_rate_e7,
      topUpTxHash,
    };
  }

  /**
   * Testnet demo only: tops up the passkey account an unpaid invoice is bound
   * to before its owner presses Pay, so the payment itself is one transaction.
   */
  async fundWarm(id: number, payWith?: PaySymbol): Promise<{ topUpTxHash: string | null }> {
    const { inv, quoted } = await this.forPayment(id, payWith);
    const quote = await quoted;
    if (inv.status !== "Draft") throw new HttpError(409, `invoice ${id} is ${inv.status}, not Draft`, "InvalidInvoiceState");
    if (!inv.payer || !(await this.isPasskeyAccount(inv.payer))) throw new HttpError(409, `invoice ${id} is not bound to a passkey account`, "Unauthorized");
    assertDemoFundingCap(inv);
    // The rate may move before the buyer pays; 2% more keeps the balance sufficient.
    return { topUpTxHash: await this.ensureSettlementFunds(inv.payer, inv, (BigInt(quote.pay_amount_stroops) * 102n) / 100n) };
  }

  async fundPrepare(id: number, payer: string, payWith?: PaySymbol): Promise<PrepareInfo> {
    const [canSign, { inv, quoted }] = await Promise.all([this.canSign(payer), this.forPayment(id, payWith)]);
    if (!canSign) throw new HttpError(400, "payer must be a Stellar account (G...) or a deployed paidmark-passkey-account (C...)");
    if (inv.status !== "Draft") throw new HttpError(409, `invoice ${id} is ${inv.status}, not Draft`, "InvalidInvoiceState");
    if (inv.payer && inv.payer !== payer) throw new HttpError(409, `invoice ${id} is bound to payer ${inv.payer}`, "Unauthorized");
    const amount = BigInt((await quoted).pay_amount_stroops);
    if (StrKey.isValidEd25519PublicKey(payer)) {
      // A classic account pays with its own money: the demo top-ups are for passkey accounts.
      const held = await this.chain.tokenBalance(inv.pay_token, payer).catch(() => 0n);
      if (held < amount) {
        const source = inv.pay_symbol === "XLM" ? "Friendbot gives Testnet XLM" : `add the ${inv.pay_symbol} trustline and get Testnet ${inv.pay_symbol} at https://faucet.circle.com`;
        throw new HttpError(409, `${payer} holds ${fromE7(held)} ${inv.pay_symbol}, but this invoice needs ${fromE7(amount)}; ${source}`, "InsufficientFunds");
      }
    } else if (withinDemoFundingCap(inv.invoice_currency, inv.invoice_amount_e7)) {
      await this.ensureSettlementFunds(payer, inv, amount);
    } else if ((await this.chain.tokenBalance(inv.pay_token, payer)) < amount) {
      // The sponsor only tops up passkeys for invoices within the demo ceiling.
      throw new HttpError(
        400,
        `Demo sponsor top-ups are capped at 50 EUR (55 USD); add ${inv.pay_symbol} to ${payer} yourself to pay this larger invoice`,
        "DemoAmountLimitExceeded",
      );
    }
    const w = deriveInvoiceAddress(this.escrowId(), id);
    return this.prepare("fund", id, payer, "deposit_for_invoice", [scv.address(payer), scv.address(w), scv.i128(amount), scv.symbol(inv.pay_symbol)], { amount });
  }

  /**
   * The payer's approval. For a locked file it sets the money aside; with
   * `confirmHash` the payer's device can end the check itself by showing the
   * secret behind it.
   */
  async releasePrepare(id: number, milestoneIndex: number, confirmHash?: string): Promise<PrepareInfo> {
    const inv = await this.readInvoice(id);
    if (inv.status !== "Funded" && inv.status !== "PartiallyReleased") {
      throw new HttpError(409, `invoice ${id} is ${inv.status}; only funded invoices can release`, "InvalidInvoiceState");
    }
    if (!inv.payer || !(await this.canSign(inv.payer))) {
      throw new HttpError(409, `invoice ${id} payer cannot sign here: it is neither a Stellar account nor a passkey account`, "Unauthorized");
    }
    if (milestoneIndex >= inv.milestones.length) throw new HttpError(400, "milestone index out of range", "InvalidMilestoneIndex");
    if (inv.released[milestoneIndex]) throw new HttpError(409, "milestone already released", "MilestoneAlreadyReleased");
    await this.assertFileHere(id, milestoneIndex);
    return this.prepare("release", id, inv.payer, "release_milestone", this.approval(id, milestoneIndex, confirmHash), { milestoneIndex });
  }

  private approval(id: number, milestoneIndex: number, confirmHash?: string): xdr.ScVal[] {
    return [scv.u64(id), scv.u32(milestoneIndex), scv.option(confirmHash ? scv.bytes(hexToBytes(confirmHash)) : null)];
  }

  /** Nobody approves a locked file that never reached this server. */
  private async assertFileHere(id: number, milestoneIndex: number): Promise<void> {
    const review = (await this.readReview(id))?.[milestoneIndex];
    if (review?.key_hash && !review.released && !(await this.settlement.files?.has(id, milestoneIndex, review))) {
      throw new HttpError(409, "the file of this milestone has not arrived here yet; the studio has to send it before it can be approved", "FileMissing");
    }
  }

  async settleDelivery(id: number, milestoneIndex: number, secretHex: string | null) {
    const { result, receipt } = await this.settlement.settle(id, milestoneIndex, secretHex);
    return { txHash: result.hash, tx: txInfo(result), receipt };
  }

  async proveBadPiece(id: number, milestoneIndex: number, bad: BadPiece) {
    const { result, returnedStroops } = await this.settlement.refute(id, milestoneIndex, bad);
    return { txHash: result.hash, tx: txInfo(result), returnedStroops };
  }

  followAward(id: number, milestoneIndex: number): Promise<void> {
    return this.settlement.follow(id, milestoneIndex);
  }

  /**
   * Contractor protection, signed in the browser by a passkey account or a wallet:
   * `deliver` is `mark_milestone_delivered` by the lead contractor (first
   * split recipient), `dispute` is `dispute_milestone` by the payer,
   * `resolve` is `resolve_dispute` by the arbiter the invoice names and
   * `offer` is `offer_split` and `seal` is `seal_offer` by either side.
   */
  async milestonePrepare(id: number, milestoneIndex: number, action: MilestoneAction, details: MilestoneDetails = {}): Promise<PrepareInfo> {
    const { fileHash, keyHash, piecesRoot, payStudio, side, studioBps, seal } = details;
    if (action === "seal" && (!side || seal === undefined)) throw new HttpError(400, "a sealed offer needs side and seal", "MissingOffer");
    if (action === "offer" && (!side || studioBps === undefined)) throw new HttpError(400, "an offer needs side and studioBps", "MissingOffer");
    if (action === "resolve" && payStudio === undefined) throw new HttpError(400, "a decision needs payStudio", "MissingDecision");
    if (action === "deliver" && !fileHash) throw new HttpError(400, "a delivery needs the SHA-256 of the delivered file", "MissingDeliveryHash");
    if (action === "deliver" && !keyHash !== !piecesRoot) throw new HttpError(400, "a locked file needs both keyHash and piecesRoot", "MissingDeliveryHash");
    const inv = await this.readInvoice(id);
    if (inv.status !== "Funded" && inv.status !== "PartiallyReleased") {
      throw new HttpError(409, `invoice ${id} is ${inv.status}; only funded invoices have milestones under review`, "InvalidInvoiceState");
    }
    if (milestoneIndex >= inv.milestones.length) throw new HttpError(400, "milestone index out of range", "InvalidMilestoneIndex");
    if (inv.released[milestoneIndex]) throw new HttpError(409, "milestone already released", "MilestoneAlreadyReleased");
    if (action === "resolve" && !inv.arbiter) throw new HttpError(409, `invoice ${id} names no arbiter: the two sides agree on a split, or the deadline settles it`, "NoArbiter");
    const bySide = side === "studio" ? { signer: inv.splits[0]?.recipient, role: "lead contractor (first split recipient)" } : { signer: inv.payer, role: "payer" };
    const { signer, role, method } = {
      deliver: { signer: inv.splits[0]?.recipient, role: "lead contractor (first split recipient)", method: "mark_milestone_delivered" },
      dispute: { signer: inv.payer, role: "payer", method: "dispute_milestone" },
      resolve: { signer: inv.arbiter, role: "arbiter", method: "resolve_dispute" },
      offer: { ...bySide, method: "offer_split" },
      seal: { ...bySide, method: "seal_offer" },
    }[action];
    if (!signer || !(await this.canSign(signer))) {
      throw new HttpError(409, `invoice ${id} ${role} is neither a Stellar account nor a passkey account; it must sign ${method} with its own wallet`, "Unauthorized");
    }
    const args = [scv.u64(id), scv.u32(milestoneIndex)];
    if (action === "deliver") args.push(scv.bytes(hexToBytes(fileHash!)), fileLock(keyHash, piecesRoot));
    if (action === "resolve") args.push(scv.bool(payStudio!));
    if (action === "offer") args.push(scv.address(signer), scv.option(studioBps === null ? null : scv.u32(studioBps!)));
    if (action === "seal") args.push(scv.address(signer), scv.option(seal === null ? null : scv.bytes(hexToBytes(seal!))));
    return this.prepare(action, id, signer, method, args, { milestoneIndex });
  }

  /** Takes one side's number and salt. With both here they are opened in one transaction; the seals carry the signatures. */
  async openOffer(id: number, milestoneIndex: number, side: "client" | "studio", studioBps: number, saltHex: string): Promise<{ opened: { settled: boolean; txHash: string; tx: TxInfo } | null }> {
    const desk = this.offers;
    if (!desk) throw new HttpError(409, "this server opens no sealed offers", "OffersOff");
    const review = async () => (await this.readReview(id))?.[milestoneIndex];
    await desk.take(id, milestoneIndex, side, { studioBps, salt: saltHex }, await review());
    return this.offerLock.run(async () => {
      const now = await review();
      const both = now && !now.released ? await desk.both(id, milestoneIndex, now) : null;
      if (!both) return { opened: null };
      const args = [scv.u64(id), scv.u32(milestoneIndex), scv.u32(both.client.studioBps), scv.bytes(hexToBytes(both.client.salt)), scv.u32(both.studio.studioBps), scv.bytes(hexToBytes(both.studio.salt))];
      const r = await this.callEscrow("open_offers", args);
      await desk.forget(id, milestoneIndex);
      const settled = both.client.studioBps >= both.studio.studioBps;
      if (r.returnValue != null) this.noteTx(id, "release", r.hash, milestoneIndex);
      else if (settled) void this.settlement.follow(id, milestoneIndex);
      this.stateCache = null;
      return { opened: { settled, txHash: r.hash, tx: txInfo(r) } };
    });
  }

  /**
   * The demo studio's answer to a sealed offer: it seals the least it would
   * take, half, without knowing the other number, and hands that to the desk.
   */
  studioAnswerSeal(id: number, milestoneIndex: number): Promise<{ settled: boolean; txHash: string } | null> {
    return this.studioLock.run(async () => {
      const [inv, reviews] = await Promise.all([this.readInvoice(id), this.readReview(id)]);
      this.requireDemoStudio(inv);
      const review = reviews?.[milestoneIndex];
      if (!review || review.released || review.awarded_at !== "0" || !review.payer_sealed) return null;
      // One salt per round, so a second try after a failure makes the same seal.
      const salt = createHmac("sha256", this.studio.contractor.rawSecretKey()).update(`paidmark-sealed-offer-v1:${this.escrowId()}:${id}/${milestoneIndex}/${review.payer_sealed}`).digest("hex");
      const seal = await offerSeal({ invoice: id, milestone: milestoneIndex, side: "studio", studioBps: STUDIO_MIN_SPLIT_BPS, saltHex: salt });
      if (review.contractor_sealed !== seal) {
        await this.chain.invoke({
          source: this.studio.contractor,
          feeBump: this.sponsor,
          contractId: this.escrowId(),
          method: "seal_offer",
          args: [scv.u64(id), scv.u32(milestoneIndex), scv.address(this.studio.contractor.publicKey()), scv.option(scv.bytes(hexToBytes(seal)))],
        });
      }
      return (await this.openOffer(id, milestoneIndex, "studio", STUDIO_MIN_SPLIT_BPS, salt)).opened;
    });
  }

  /**
   * An invoice of the ready desk: created, paid from the account that `key`
   * controls, and delivered by the demo studio, which `report` tells about it.
   */
  async prepareReadyInvoice(key: SoftwarePasskey, spoiled: boolean, report: (id: number, ledger: number) => Promise<unknown>): Promise<{ id: number; account: string }> {
    const created = await this.createInvoice(spoiled ? { ...READY_INVOICE, reference: SPOILED_REFERENCE } : READY_INVOICE);
    const id = created.invoiceId;
    const { accountAddress: account } = await this.deployPasskey({
      credentialIdHex: bytesToHex(key.credentialId),
      publicKeyHex65: bytesToHex(key.publicKey),
      rpId: key.rpId,
      fundTestXlm: false,
      payInvoiceId: id,
    });
    const prep = await this.fundPrepare(id, account);
    await this.submitPrepared(prep.requestId, sigDataToJson(await signWithSoftwarePasskey(key, hexToBytes(prep.challengeHex32))));
    await report(id, created.tx.ledger);
    for (let tries = 40; tries > 0; tries--) {
      if ((await this.readReview(id))?.[0]?.key_hash) return { id, account };
      await new Promise((r) => setTimeout(r, 3_000));
    }
    throw new Error(`the demo studio did not deliver invoice #${id}`);
  }

  /** Replaces the first key of a ready account by the visitor's. */
  async handOver(account: string, current: SoftwarePasskey, next: { credentialIdHex: string; publicKeyHex65: string }): Promise<{ txHash: string }> {
    const r = await this.relay(account, "rotate_passkey", [scv.bytes(hexToBytes(next.credentialIdHex)), scv.bytes(hexToBytes(next.publicKeyHex65))], { [account]: this.passkeySigner(current) });
    this.log(`ready account ${account} now belongs to its visitor (${r.hash})`);
    return { txHash: r.hash };
  }

  /** 409 unless the demo studio is the lead contractor of the invoice, so its keys may act on it. */
  private requireDemoStudio(inv: InvoiceView): void {
    if (inv.splits[0]?.recipient !== this.studio.contractor.publicKey()) {
      throw new HttpError(409, `invoice ${inv.id} does not pay the demo studio; its own contractor and arbiter sign for it`, "NotDemoStudio");
    }
  }

  /**
   * Marks the next open milestone delivered. The client may approve that very
   * milestone while the delivery is on its way; the contract then refuses it, and
   * the ledger is read again for the milestone that comes after.
   */
  async studioDeliver(id: number) {
    const overtaken = (e: unknown) => e instanceof PaidmarkContractError && e.errorName === "MilestoneAlreadyReleased";
    for (let left = MAX_MILESTONES; ; left--) {
      try {
        return await this.deliverOpenMilestone(id);
      } catch (e) {
        if (left <= 1 || !overtaken(e)) throw e;
        this.log(`invoice #${id}: the client approved a milestone before its delivery arrived; looking for the next one`);
      }
    }
  }

  private deliverOpenMilestone(id: number) {
    return this.studioLock.run(async () => {
      const [inv, reviews] = await Promise.all([this.readInvoice(id), this.readReview(id)]);
      this.requireDemoStudio(inv);
      const milestoneIndex = inv.released.findIndex((r) => !r);
      const open = inv.status === "Funded" || inv.status === "PartiallyReleased";
      if (!open || milestoneIndex < 0 || reviews?.some((r) => !r.released && r.delivered_at !== "0")) return null;
      const kind = inv.reference === SPOILED_REFERENCE ? "spoiled" : milestoneIndex === 0 && inv.milestones.length > 1 ? "first" : "final";
      const { slip } = await this.demoWork.parcel(id, milestoneIndex, kind);
      const r = await this.chain.invoke({
        source: this.studio.contractor,
        feeBump: this.sponsor,
        contractId: this.escrowId(),
        method: "mark_milestone_delivered",
        args: [scv.u64(id), scv.u32(milestoneIndex), scv.bytes(hexToBytes(await parcelHash(slip))), fileLock(slip.key, slip.pieces)],
      });
      this.stateCache = null;
      return { milestoneIndex, txHash: r.hash, tx: txInfo(r) };
    });
  }

  async studioArbitrate(id: number, milestoneIndex: number, payStudio: boolean): Promise<{ txHash: string; tx: TxInfo }> {
    const inv = await this.readInvoice(id);
    this.requireDemoStudio(inv);
    if (inv.arbiter !== this.arbiter.publicKey()) {
      throw new HttpError(409, inv.arbiter ? `invoice ${id} names its own arbiter, ${inv.arbiter}; only that account can decide` : `invoice ${id} names no arbiter`, "ArbiterNotManaged");
    }
    await this.requireManagedArbiter("decide a dispute", "resolve_dispute");
    const args = [scv.u64(id), scv.u32(milestoneIndex), scv.bool(payStudio)];
    try {
      await this.chain.read(this.escrowId(), "resolve_dispute", args);
    } catch (e) {
      const name = contractErrorName(e);
      throw new HttpError(422, `resolve_dispute rejected in simulation: ${name}`, name);
    }
    const r = await this.relay(this.escrowId(), "resolve_dispute", args, { [this.arbiter.publicKey()]: this.arbiter });
    if (payStudio && r.returnValue) this.noteTx(id, "release", r.hash, milestoneIndex);
    else if (payStudio) void this.settlement.follow(id, milestoneIndex);
    this.stateCache = null;
    return { txHash: r.hash, tx: txInfo(r) };
  }

  /**
   * The demo studio's answer to a split the client offers: it takes half or
   * more, and asks for half when it is offered less. Null without an open offer.
   */
  studioAnswerOffer(id: number, milestoneIndex: number): Promise<{ studioBps: number; settled: boolean; txHash: string; tx: TxInfo } | null> {
    return this.studioLock.run(async () => {
      const [inv, reviews] = await Promise.all([this.readInvoice(id), this.readReview(id)]);
      this.requireDemoStudio(inv);
      const review = reviews?.[milestoneIndex];
      if (!review || review.released || review.awarded_at !== "0" || review.payer_offer === null) return null;
      const studioBps = Math.max(review.payer_offer, STUDIO_MIN_SPLIT_BPS);
      if (review.contractor_offer === studioBps) return null;
      const r = await this.chain.invoke({
        source: this.studio.contractor,
        feeBump: this.sponsor,
        contractId: this.escrowId(),
        method: "offer_split",
        args: [scv.u64(id), scv.u32(milestoneIndex), scv.address(this.studio.contractor.publicKey()), scv.option(scv.u32(studioBps))],
      });
      // The studio took the client's number. For a locked file the money is set aside first, so there is no receipt yet.
      const settled = studioBps === review.payer_offer;
      if (r.returnValue != null) this.noteTx(id, "release", r.hash, milestoneIndex);
      else if (settled) void this.settlement.follow(id, milestoneIndex);
      this.stateCache = null;
      return { studioBps, settled, txHash: r.hash, tx: txInfo(r) };
    });
  }

  /** Permissionless `settle_lapsed_dispute`: nobody decided in time, so the split the invoice names applies. */
  async settleLapsedDispute(id: number) {
    await this.readInvoice(id);
    const disputed = (await this.readReview(id))?.findIndex((m) => m.disputed) ?? -1;
    const r = await this.callEscrow("settle_lapsed_dispute", [scv.u64(id)]);
    const receipt = (r.returnValue ?? null) as MilestoneReceiptJson | null;
    if (receipt) this.noteTx(id, "release", r.hash, receipt.milestone_index);
    else if (disputed >= 0) void this.settlement.follow(id, disputed);
    this.stateCache = null;
    return { txHash: r.hash, tx: txInfo(r), receipt };
  }

  /**
   * Once a delivered milestone's 7-day review window has passed without a
   * dispute, the relayer submits the payout (0 XLM for the contractor). A
   * locked file is opened first; its payout follows after the check time.
   */
  async claimMilestone(id: number, milestoneIndex: number) {
    await this.readInvoice(id);
    if ((await this.readReview(id))?.[milestoneIndex]?.key_hash) {
      const r = await this.settlement.claim(id, milestoneIndex);
      return { txHash: r.hash, tx: txInfo(r), receipt: null };
    }
    const r = await this.callEscrow("claim_milestone_after_review", [scv.u64(id), scv.u32(milestoneIndex)]);
    this.noteTx(id, "release", r.hash, milestoneIndex);
    this.stateCache = null;
    return { txHash: r.hash, tx: txInfo(r), receipt: r.returnValue };
  }

  /** A call of the escrow that needs no signature: simulated first, so a refusal costs nothing and names its reason. */
  private async callEscrow(method: string, args: xdr.ScVal[]): Promise<InvokeResult> {
    try {
      await this.chain.read(this.escrowId(), method, args);
    } catch (e) {
      const name = contractErrorName(e);
      throw new HttpError(422, `${method} rejected in simulation: ${name}`, name);
    }
    return this.relay(this.escrowId(), method, args);
  }

  private async prepare(
    action: Pending["action"],
    invoiceId: number,
    signer: string,
    method: string,
    args: xdr.ScVal[],
    { amount, label, contractId = this.escrowId(), milestoneIndex }: { amount?: bigint; label?: string; contractId?: string; milestoneIndex?: number } = {},
  ): Promise<PrepareInfo> {
    this.purgePending();
    let invocation: PendingInvocation;
    try {
      invocation = await this.chain.prepareInvoke(
        { source: this.channel, feeBump: this.sponsor, contractId, method, args },
        signer,
      );
    } catch (e) {
      throw new HttpError(422, `simulation rejected ${method}: ${contractErrorName(e)}`, "SimulationFailed");
    }
    const requestId = randomUUID();
    this.pending.set(requestId, { action, invoiceId, signer, invocation, milestoneIndex, expires: Date.now() + PENDING_TTL_MS });
    return {
      requestId,
      challengeHex32: bytesToHex(invocation.payload),
      signer,
      action: label ?? `${method}(${invoiceId})`,
      expiresAtLedger: invocation.validUntil,
      amountStroops: amount?.toString(),
      ...(StrKey.isValidEd25519PublicKey(signer) ? { authPreimageXdr: invocation.preimageXdr } : {}),
    };
  }

  async submitPrepared(requestId: string, sigJson: WebAuthnSigDataJson | WalletSigJson) {
    this.purgePending();
    const p = this.pending.get(requestId);
    if (!p) throw new HttpError(404, "unknown or expired request id", "RequestExpired");
    if (!GENERIC_ACTIONS.has(p.action)) {
      throw new HttpError(409, `request id ${requestId} was issued for ${p.action}; submit it to /api/invoices/${p.action === "create" ? "submit-create" : `${p.invoiceId}/submit-cancel`}`, "PrepareMismatch");
    }
    const wallet = "walletSignatureBase64" in sigJson;
    if (wallet !== StrKey.isValidEd25519PublicKey(p.signer)) {
      throw new HttpError(400, `${p.signer} signs with ${wallet ? "a passkey assertion" : "walletSignatureBase64 from its wallet"}`, "SignatureKindMismatch");
    }
    let sig: ExternalSignature;
    if (wallet) {
      const ed25519Signature = new Uint8Array(Buffer.from(sigJson.walletSignatureBase64, "base64"));
      if (!Keypair.fromPublicKey(p.signer).verify(p.invocation.payload, ed25519Signature)) {
        throw new HttpError(400, `the wallet signature is not from ${p.signer}; select that account in the wallet and sign again`, "SignatureMismatch");
      }
      sig = { ed25519Signature };
    } else {
      sig = sigDataFromJson(sigJson);
    }
    this.pending.delete(requestId);
    const r = await this.complete(p, sig);
    if (p.action === "fund") this.noteTx(p.invoiceId, "funding", r.hash);
    else if ((p.action === "release" || p.action === "resolve" || p.action === "offer") && p.milestoneIndex !== undefined) {
      // A payout returns its receipt. Without one the money may be set aside for a locked file.
      if (r.returnValue) this.noteTx(p.invoiceId, "release", r.hash, p.milestoneIndex);
      else void this.settlement.follow(p.invoiceId, p.milestoneIndex);
    }
    this.stateCache = null;
    return { action: p.action, signedBy: wallet ? ("wallet" as const) : ("passkey" as const), txHash: r.hash, tx: txInfo(r), result: r.returnValue };
  }

  async releaseDemo(id: number, milestoneIndex: number) {
    const inv = await this.readInvoice(id);
    let signers: Record<string, AuthSigner>;
    if (inv.payer && inv.payer === this.external.publicKey()) {
      // Paid by the server-held external wallet through the SEP-0007 demo.
      signers = { [inv.payer]: this.external };
    } else {
      const demo = await this.ensureDemoPayer();
      if (inv.payer !== demo.account) {
        throw new HttpError(409, `invoice ${id} payer is ${inv.payer ?? "unset"}, not the demo payer; release with that passkey`, "Unauthorized");
      }
      signers = { [demo.account]: this.passkeySigner(demo.passkey) };
    }
    await this.assertFileHere(id, milestoneIndex);
    const secret = randomBytes(32);
    const r = await this.relay(this.escrowId(), "release_milestone", this.approval(id, milestoneIndex, createHash("sha256").update(secret).digest("hex")), signers);
    this.stateCache = null;
    if (r.returnValue == null) {
      // A locked file. This server signs for the demo payer, so it also opens and checks the file for it.
      await this.settlement.follow(id, milestoneIndex);
      if ((await this.readReview(id))?.[milestoneIndex]?.opened_at === "0") {
        // Only the studio has the key. The payout follows when it answers, or the money comes back after three days.
        return { txHash: r.hash, tx: txInfo(r), receipt: null, awarded: true };
      }
      const bad = await this.settlement.inspect(id, milestoneIndex);
      if (bad) return { ...(await this.proveBadPiece(id, milestoneIndex, bad)), receipt: null };
      return this.settleDelivery(id, milestoneIndex, secret.toString("hex"));
    }
    this.noteTx(id, "release", r.hash, milestoneIndex);
    return { txHash: r.hash, tx: txInfo(r), receipt: r.returnValue };
  }

  /**
   * The deposit box of `id` for `payer`: an address any wallet can pay with a
   * plain transfer. The escrow derives it from the invoice and the payer, so
   * the money can only fund this invoice or go back to this payer.
   */
  async depositBox(id: number, payer: string, payWith?: string): Promise<DepositBoxInfo> {
    const inv = await this.readInvoice(id);
    const payable = inv.status === "Draft" && Date.now() / 1000 <= Number(inv.expiry_ts);
    if (payable && inv.payer && inv.payer !== payer) {
      throw new HttpError(409, `invoice ${id} is bound to payer ${inv.payer}, not ${payer}`, "Unauthorized");
    }
    const address = await deriveDepositBoxAddress({ escrowContractId: this.escrowId(), invoiceId: id, payer, networkPassphrase: this.d.networkPassphrase });
    const first = this.inPayToken(inv, payWith).pay_symbol;
    const tokens = await Promise.all(
      acceptedSymbols(inv).map(async (symbol): Promise<DepositBoxToken> => {
        const view = paidIn(inv, symbol)!;
        // A token without a price right now cannot fund the invoice, but the address still shows what it holds.
        const [balance, live] = await Promise.all([
          this.chain.tokenBalance(view.pay_token, address),
          payable ? this.liveQuote(id, symbol).catch((e: unknown) => (symbol === first ? Promise.reject(e) : null)) : null,
        ]);
        return {
          paySymbol: symbol,
          balanceStroops: balance.toString(),
          dueStroops: live?.pay_amount_stroops ?? null,
          fundable: live !== null && coversInvoice(view, BigInt(live.pay_amount_stroops), balance),
          refundable: !payable && balance > 0n,
        };
      }),
    );
    // What the client really sent wins over what the page last showed.
    const shown = tokens.find((t) => t.fundable) ?? tokens.find((t) => t.paySymbol === first && (payable || t.refundable)) ?? tokens.find((t) => t.refundable) ?? tokens[0]!;
    if (payable) {
      this.watchedBoxes.set(`${id}|${payer}`, { id, payer, until: Date.now() + BOX_WATCH_MS });
      if (this.watchedBoxes.size > BOX_WATCH_MAX) this.watchedBoxes.delete(this.watchedBoxes.keys().next().value!);
    }
    return {
      invoiceId: id,
      payer,
      address,
      invoiceStatus: inv.status,
      ...shown,
      tokens,
    };
  }

  /** Locks a deposit box's money into its invoice. Anyone may ask: `fund_from_box` needs no signature. */
  async fundFromBox(id: number, input: FundFromBoxInput): Promise<FundFromBoxResult> {
    const payer = input.mode === "demo-wallet" ? this.external.publicKey() : input.payer;
    const key = `${id}|${payer}`;
    const running = this.boxFunding.get(key);
    if (running) return running;
    const send = input.mode === "demo-wallet" ? (input.tooMuch ? DEMO_EXCESS_STROOPS : 0n) : null;
    const job = this.lockDepositBox(id, payer, send, input.mode === "demo-wallet" ? input.pay : undefined).finally(() => this.boxFunding.delete(key));
    this.boxFunding.set(key, job);
    return job;
  }

  /** `extra` is what the demo wallet sends on top of the amount due; null when the payer has already sent the money. */
  private async lockDepositBox(id: number, payer: string, extra: bigint | null, payWith?: PaySymbol): Promise<FundFromBoxResult> {
    const draft = await this.readInvoice(id);
    if (draft.status !== "Draft") throw new HttpError(409, `invoice ${id} is ${draft.status}, not Draft`, "InvalidInvoiceState");
    const box = await this.depositBox(id, payer, payWith);
    const inv = this.inPayToken(draft, box.paySymbol);
    let transfer: FundFromBoxResult["transfer"] = null;
    if (extra !== null) {
      assertDemoFundingCap(inv, "Demo external wallet funding is capped at 50 EUR (55 USD); send larger invoices from your own wallet");
      const ext = await this.ensureExternalWallet();
      const amount = BigInt(box.dueStroops ?? inv.quoted_pay_amount_stroops) + extra;
      const held = await this.xlmBalance(payer);
      const needXlm = (inv.pay_symbol === "XLM" ? amount : 0n) + toE7("5");
      if (held < needXlm) await this.topUp(payer, needXlm + toE7("5") - held);
      if (inv.pay_symbol !== "XLM") {
        if ((await this.creditLine(payer, inv.pay_symbol)) === null) {
          const hash = await this.submitClassic(ext, (b) => b.addOperation(Operation.changeTrust({ asset: classicAsset(inv.pay_symbol) })));
          this.log(`external wallet opened a Testnet ${inv.pay_symbol} trustline (${hash})`);
        }
        await this.ensureSettlementFunds(payer, inv, amount);
      }
      const t = await this.externalLock.run(() => withFreshSequence(() => this.chain.transfer(inv.pay_token, ext, box.address, amount)));
      transfer = { txHash: t.hash, explorerUrl: t.explorerUrl, amountStroops: amount.toString(), memo: null };
    }
    const args = [scv.u64(id), scv.address(payer), scv.symbol(inv.pay_symbol)];
    try {
      await this.chain.read(this.escrowId(), "fund_from_box", args);
    } catch (e) {
      const name = contractErrorName(e);
      throw new HttpError(422, `fund_from_box rejected in simulation: ${name}${name === "AmountTooLow" ? `: ${box.address} does not hold the amount due yet` : ""}`, name);
    }
    const r = await this.relay(this.escrowId(), "fund_from_box", args, {});
    const after = r.returnValue as InvoiceJson;
    this.noteTx(id, "funding", r.hash);
    this.watchedBoxes.delete(`${id}|${payer}`);
    this.stateCache = null;
    if (extra !== null && inv.pay_symbol === "USDC") {
      void this.ensureSettlementFunds(payer, inv, DEMO_PAYER_USDC_LOW_STROOPS).catch((e: unknown) => this.warn(`external wallet restock failed: ${errorMessage(e)}`));
    }
    return {
      invoiceId: id,
      payer,
      depositBox: box.address,
      transfer,
      txHash: r.hash,
      tx: txInfo(r),
      fundedStroops: after.funded_amount,
      fundingMethod: after.funding_method,
      lockedRate: after.locked_fx_rate_e7,
      discountStroops: after.discount_amount,
      returned: await this.returnedExcess(id, box.address, inv.pay_token, BigInt(box.balanceStroops) + BigInt(transfer?.amountStroops ?? 0), after, r.hash),
    };
  }

  /**
   * What `fund_from_box` sent back besides the discount: the payment above the
   * amount due. A payer without a trustline cannot receive it, then all of it
   * stays in the box and can be returned later.
   */
  private async returnedExcess(id: number, box: string, token: string, held: bigint, after: InvoiceJson, txHash: string): Promise<FundFromBoxResult["returned"]> {
    const rest = held - BigInt(after.funded_amount);
    if (rest <= 0n) return null;
    if ((await this.chain.tokenBalance(token, box)) > 0n) {
      console.warn(`[api] ${rest} stroops above invoice #${id} could not be returned to the payer yet; they wait at ${box}`);
      return null;
    }
    const excess = rest - BigInt(after.discount_amount);
    return excess > 0n ? { txHash, amountStroops: excess.toString() } : null;
  }

  /**
   * Locks deposits of the boxes shown in the last hour, so a payer can close
   * the page after sending. `onFunded` gets the same result as the endpoint.
   */
  async sweepDepositBoxes(onFunded: (r: FundFromBoxResult) => void): Promise<void> {
    for (const [key, w] of this.watchedBoxes) {
      if (Date.now() > w.until) {
        this.watchedBoxes.delete(key);
        continue;
      }
      if (this.boxFunding.has(key)) continue;
      try {
        const box = await this.depositBox(w.id, w.payer);
        if (box.dueStroops === null) this.watchedBoxes.delete(key);
        else this.watchedBoxes.set(key, w);
        if (box.fundable) onFunded(await this.fundFromBox(w.id, { mode: "already-sent", payer: w.payer }));
      } catch (e) {
        console.warn(`[api] deposit box of invoice #${w.id} could not be checked: ${errorMessage(e)}`);
      }
    }
  }

  /** One transfer from `payer` to this invoice's deposit box, to be signed before the money is there. */
  async autopayDraft(id: number, payer: string, payWith?: PaySymbol): Promise<AutopayDraft> {
    const inv = this.inPayToken(await this.readInvoice(id), payWith);
    if (inv.status !== "Draft") throw new HttpError(409, `invoice ${id} is ${inv.status}, not Draft`, "InvalidInvoiceState");
    const { address, ...all } = await this.depositBox(id, payer, inv.pay_symbol);
    const box = tokenOfBox(all, inv.pay_symbol);
    if (box.dueStroops === null) throw new HttpError(409, `invoice ${id} has expired`, "InvoiceExpired");
    // 1% more than today's amount, so a small rate move cannot leave it short; the rest comes back.
    const amount = inv.pay_symbol === "EURC" ? BigInt(box.dueStroops) : (BigInt(box.dueStroops) * 101n + 99n) / 100n;
    const t = await this.chain.prepareTransfer({ tokenId: inv.pay_token, from: payer, to: address, amount, validForLedgers: AUTOPAY_LEDGERS });
    return { paySymbol: inv.pay_symbol as PaySymbol, amountStroops: amount.toString(), entryXdr: t.entryXdr, payloadHex: bytesToHex(t.payload), validUntilLedger: t.validUntil };
  }

  autopaySign(draft: AutopayDraft, sig: WebAuthnSigDataJson): Promise<string> {
    return this.chain.signTransfer(draft.entryXdr, draft.validUntilLedger, hexToBytes(draft.payloadHex), sigDataFromJson(sig));
  }

  async autopayCheck(order: AutopayOrder): Promise<{ balance: bigint; inBox: bigint; ledger: number; payable: boolean }> {
    const inv = this.inPayToken(await this.readInvoice(order.invoiceId), order.paySymbol);
    const [box, balance, latest] = await Promise.all([
      this.depositBox(order.invoiceId, order.payer, inv.pay_symbol).then((b) => tokenOfBox(b, inv.pay_symbol)).catch((e: unknown) => {
        // Another account became the payer in the meantime.
        if (e instanceof HttpError && e.code === "Unauthorized") return null;
        throw e;
      }),
      this.chain.tokenBalance(inv.pay_token, order.payer),
      this.chain.latestLedger(),
    ]);
    return { balance, inBox: BigInt(box?.balanceStroops ?? 0), ledger: latest.sequence, payable: box?.dueStroops != null };
  }

  async autopayTransfer(order: AutopayOrder): Promise<string> {
    const [draft, box] = await Promise.all([this.readInvoice(order.invoiceId), this.depositBox(order.invoiceId, order.payer, order.paySymbol)]);
    const inv = this.inPayToken(draft, order.paySymbol);
    const p = { tokenId: inv.pay_token, from: order.payer, to: box.address, amount: BigInt(order.amountStroops), feeBump: this.sponsor };
    return (await this.beside(scv.u64(order.invoiceId).toXdr("base64"), (source) => this.chain.submitTransfer({ ...p, source }, order.entryXdr))).hash;
  }

  /** Returns a deposit box's money to its payer once it cannot fund the invoice any more. */
  async refundBox(id: number, payer: string, symbol?: string): Promise<RefundBoxResult> {
    const all = await this.depositBox(id, payer, symbol);
    const box = { address: all.address, ...(symbol ? tokenOfBox(all, symbol) : all) };
    if (box.balanceStroops === "0") throw new HttpError(409, `the deposit address of ${payer} for invoice ${id} is empty`, "NothingToRefund");
    if (!box.refundable) {
      throw new HttpError(409, `invoice ${id} can still be paid from this deposit, so only ${payer} can take it back, by signing refund_box`, "DepositStillPayable");
    }
    const inv = this.inPayToken(await this.readInvoice(id), box.paySymbol);
    const r = await this.relay(this.escrowId(), "refund_box", [scv.u64(id), scv.address(payer), scv.address(inv.pay_token)], {});
    this.log(`deposit box of invoice #${id} returned ${String(r.returnValue)} stroops to ${payer} (${r.hash})`);
    return { invoiceId: id, payer, depositBox: box.address, paySymbol: box.paySymbol, refundedStroops: String(r.returnValue), txHash: r.hash, tx: txInfo(r) };
  }

  /**
   * Arbiter path for a plain SAC transfer that went to the shared `W...`
   * address. `reconcile_direct_muxed_deposit` accepts only the escrow
   * arbiter, with the 32-byte hash of the transfer transaction as `tx_ref`,
   * each usable once. A contract cannot see who sent a past transfer or
   * which muxed id it carried, so the arbiter checks it here first: a CAP-67
   * SAC `transfer` event from the payer to the escrow with
   * `to_muxed_id == invoice id`, adding up to the live quote.
   */
  async reconcile(id: number, input: ReconcileInput): Promise<ReconcileResult> {
    const inv = this.inPayToken(await this.readInvoice(id), input.pay);
    if (inv.status !== "Draft") throw new HttpError(409, `invoice ${id} is ${inv.status}, not Draft`, "InvalidInvoiceState");
    const w = deriveInvoiceAddress(this.escrowId(), id);
    const payer = inv.payer ?? input.payer;
    if (!payer) {
      throw new HttpError(400, `invoice ${id} has no bound payer; pass the payer address that sent the transfer`, "PayerRequired");
    }
    if (input.payer && input.payer !== payer) {
      throw new HttpError(409, `invoice ${id} is bound to payer ${inv.payer}, not ${input.payer}`, "Unauthorized");
    }
    await this.requireManagedArbiter("reconcile direct deposits", "reconcile_direct_muxed_deposit");

    // The arbiter's duty before signing: the payer must really have sent at
    // least the live quote to this invoice's W... address.
    const live = BigInt((await this.liveQuote(id, inv.pay_symbol)).pay_amount_stroops);
    let found: { totalStroops: bigint; txHashes: string[] };
    try {
      found = await findInvoiceTransfers(this.chain, {
        token: inv.pay_token,
        from: payer,
        escrow: this.escrowId(),
        invoiceId: id,
        startLedger: inv.created_ledger,
      });
    } catch (e) {
      throw new HttpError(502, `could not read transfer events to verify the payer: ${errorMessage(e)}`, "UpstreamError");
    }
    if (found.totalStroops < live) {
      throw new HttpError(
        403,
        `no transfers from ${payer} to ${w} covering the live quote were found (${found.totalStroops} of ${live} stroops); the arbiter only reconciles a deposit whose transfer event names this invoice`,
        "PayerNotVerified",
      );
    }
    let txRef: string | null = null;
    for (const h of found.txHashes) {
      if ((await this.chain.read<string | number | null>(this.escrowId(), "get_reconciled_tx", [scv.bytes(hexToBytes(h))])).value == null) {
        txRef = h;
        break;
      }
    }
    if (!txRef) {
      throw new HttpError(409, `every transfer from ${payer} to ${w} was already reconciled`, "TxAlreadyReconciled");
    }
    const args = [scv.u64(id), scv.address(payer), scv.symbol(inv.pay_symbol), scv.bytes(hexToBytes(txRef))];
    try {
      await this.chain.read(this.escrowId(), "reconcile_direct_muxed_deposit", args);
    } catch (e) {
      const rejected = contractErrorName(e);
      const hint =
        rejected === "AmountTooLow"
          ? `: no unallocated deposit of at least the live quote has reached ${w} yet`
          : rejected === "Unauthorized"
            ? `: the invoice is bound to a different payer`
            : "";
      throw new HttpError(422, `reconcile_direct_muxed_deposit rejected in simulation: ${rejected}${hint}`, rejected);
    }
    // Authorized by the escrow arbiter key; the payer never signs.
    const signers: Record<string, AuthSigner> = { [this.arbiter.publicKey()]: this.arbiter };
    const r = await this.relay(this.escrowId(), "reconcile_direct_muxed_deposit", args, signers);
    const after = r.returnValue as InvoiceJson;
    this.noteTx(id, "funding", r.hash);
    this.stateCache = null;
    return {
      invoiceId: id,
      muxedAddress: w,
      payer,
      txRef,
      txHash: r.hash,
      tx: txInfo(r),
      fundedStroops: after.funded_amount,
      fundingMethod: after.funding_method,
      lockedRate: after.locked_fx_rate_e7,
    };
  }

  /** 409 `ArbiterNotManaged` unless this API's arbiter key is the deployed escrow arbiter. */
  private async requireManagedArbiter(what: string, method: string): Promise<void> {
    const cfg = (await this.chain.read<{ arbiter?: string } | null>(this.escrowId(), "get_config")).value;
    if (cfg?.arbiter !== this.arbiter.publicKey()) {
      throw new HttpError(
        409,
        `the escrow arbiter is ${cfg?.arbiter ?? "not configured"}, not this API's arbiter key, so this API cannot ${what}; the arbiter must sign ${method}`,
        "ArbiterNotManaged",
      );
    }
  }

  /**
   * Returns a deposit sent to invoice `id`'s `W...`
   * address that no invoice holds, to the sender the arbiter verified.
   *
   * The arbiter reads the payer's CAP-67 `transfer` events to this
   * invoice's `W...` address (`to_muxed_id == id`) and owes the payer
   * what they sent, minus what the invoice locked from them, minus earlier
   * refunds (each counted at its transfer's full amount). It refuses while
   * the deposit can still fund the invoice (409 `ReconcilableDeposit`).
   * The on-chain `tx_ref` is an unspent transfer hash, or for the excess of
   * a reconciled overpayment `sha256("paidmark-unallocated-excess-v1|" || hash)`,
   * so every reference is single use, and the contract never pays more than
   * `balance - tracked_balance`.
   */
  async refundUnallocated(id: number, input: RefundUnallocatedInput): Promise<RefundUnallocatedResult> {
    const stored = await this.readInvoice(id);
    const inv = this.inPayToken(stored, input.pay);
    const w = deriveInvoiceAddress(this.escrowId(), id);
    await this.requireManagedArbiter("refund unallocated deposits", "refund_unallocated_deposit");
    const payer = input.payer;
    let transfers;
    try {
      transfers = await listInvoiceTransfers(this.chain, { token: inv.pay_token, from: payer, escrow: this.escrowId(), invoiceId: id, startLedger: inv.created_ledger });
    } catch (e) {
      throw new HttpError(502, `could not read transfer events to verify the sender: ${errorMessage(e)}`, "UpstreamError");
    }
    if (transfers.length === 0) {
      throw new HttpError(403, `no transfers from ${payer} to ${w} were found in the last ~7 days of events; the arbiter only refunds a verified sender`, "PayerNotVerified");
    }
    const registry = async (ref: string): Promise<string | null> => {
      const v = (await this.chain.read<string | number | null>(this.escrowId(), "get_reconciled_tx", [scv.bytes(hexToBytes(ref))])).value;
      return v == null ? null : String(v);
    };
    const rows = await Promise.all(
      transfers.map(async (t) => ({ ...t, reg: await registry(t.txHash), excessRef: excessRefFor(t.txHash), excessReg: await registry(excessRefFor(t.txHash)) })),
    );
    const refunded = new Set(rows.filter((r) => r.reg === "0" || r.excessReg === "0").map((r) => r.txHash));
    const allocated = inv.status !== "Draft" && inv.payer === payer && stored.pay_symbol === inv.pay_symbol ? BigInt(inv.funded_amount) + BigInt(inv.discount_amount) : 0n;
    const acct = owedToPayer({ transfers, allocatedStroops: allocated, refundedTxHashes: refunded });
    if (acct.owedStroops <= 0n) {
      throw new HttpError(409, `nothing to refund: ${payer} sent ${acct.sentStroops} stroops to ${w}, the invoice holds ${allocated} of them and ${acct.refundedUpperStroops} were refunded`, "NothingToRefund");
    }
    const fresh = rows.filter((r) => r.reg === null).sort((a, b) => b.ledger - a.ledger)[0];
    const excess = rows.find((r) => r.reg === String(id) && r.excessReg === null);
    const pick = fresh ? { ref: fresh.txHash, kind: "transfer" as const, row: fresh } : excess ? { ref: excess.excessRef, kind: "excess" as const, row: excess } : null;
    if (!pick) throw new HttpError(409, `every transfer from ${payer} to ${w} was already reconciled or refunded`, "TxAlreadyReconciled");
    if (inv.status === "Draft" && pick.kind === "transfer" && Date.now() / 1000 <= Number(inv.expiry_ts)) {
      const canFund = await this.chain
        .read(this.escrowId(), "reconcile_direct_muxed_deposit", [scv.u64(id), scv.address(payer), scv.symbol(inv.pay_symbol), scv.bytes(hexToBytes(pick.ref))])
        .then(
          () => true,
          () => false,
        );
      if (canFund) {
        throw new HttpError(409, `the deposit from ${payer} can still fund invoice ${id}; reconcile it with POST /api/invoices/${id}/reconcile instead of refunding it`, "ReconcilableDeposit");
      }
    }
    const unallocated = BigInt((await this.chain.read<string>(this.escrowId(), "unallocated_balance", [scv.address(inv.pay_token)])).value ?? "0");
    let amount = acct.owedStroops;
    if (amount > pick.row.amountStroops) amount = pick.row.amountStroops;
    if (amount > unallocated) amount = unallocated;
    if (amount <= 0n) throw new HttpError(409, `the escrow holds 0 unallocated ${inv.pay_symbol}; nothing can be refunded without touching a funded invoice`, "NothingToRefund");
    const args = [scv.address(inv.pay_token), scv.address(payer), scv.i128(amount), scv.bytes(hexToBytes(pick.ref))];
    try {
      await this.chain.read(this.escrowId(), "refund_unallocated_deposit", args);
    } catch (e) {
      const name = contractErrorName(e);
      throw new HttpError(422, `refund_unallocated_deposit rejected in simulation: ${name}`, name);
    }
    const r = await this.relay(this.escrowId(), "refund_unallocated_deposit", args, { [this.arbiter.publicKey()]: this.arbiter });
    this.stateCache = null;
    this.log(`arbiter refunded ${amount} unallocated stroops of invoice #${id} to ${payer} (${r.hash})`);
    return {
      invoiceId: id,
      muxedAddress: w,
      payer,
      token: inv.pay_token,
      paySymbol: inv.pay_symbol,
      txRef: pick.ref,
      refKind: pick.kind,
      refTransferTx: pick.row.txHash,
      sentStroops: acct.sentStroops.toString(),
      allocatedStroops: allocated.toString(),
      owedStroops: acct.owedStroops.toString(),
      unallocatedBeforeStroops: unallocated.toString(),
      refundedStroops: amount.toString(),
      txHash: r.hash,
      tx: txInfo(r),
    };
  }

  /* ---------------- SDF Test Anchor (SEP-45 / SEP-24) ---------------- */

  anchorInfo() {
    return this.anchor.info("USDC");
  }

  async anchorChallenge(account: string) {
    if (!(await this.isPasskeyAccount(account))) {
      throw new HttpError(400, `${account} is not a deployed paidmark-passkey-account; SEP-45 here signs with a passkey account`, "NotPasskeyAccount");
    }
    const latest = await this.chain.latestLedger();
    return this.anchor.challenge(account, latest.sequence);
  }

  anchorToken(input: { account: string; authorizationEntries: string; validUntilLedger: number; challengeHex32?: string } & WebAuthnSigDataJson) {
    return this.anchor.token(input.account, input.authorizationEntries, input.validUntilLedger, sigDataFromJson(input), input.challengeHex32);
  }

  anchorInteractive(input: { kind: "deposit" | "withdraw"; token: string; account: string; assetCode: string; amount?: string }) {
    return this.anchor.interactive(input.kind, input.token, input.account, input.assetCode, input.amount);
  }

  anchorTransaction(token: string, id: string): Promise<Sep24Transaction> {
    return this.anchor.transaction(token, id);
  }

  /**
   * Cash out, step 1: the USDC transfer the anchor waits for, for the passkey
   * to sign. Destination, amount and memo id come from the anchor's own answer
   * to the signed-in account, never from the request.
   */
  async anchorCashoutPrepare(input: { token: string; id: string; account: string }): Promise<PrepareInfo & WithdrawalTransfer> {
    const tx = await this.anchor.transaction(input.token, input.id);
    let t: WithdrawalTransfer;
    try {
      t = withdrawalTransfer(tx, input.account, `USDC:${TESTNET_USDC_ISSUER}`);
    } catch (e) {
      throw new HttpError(409, errorMessage(e), "WithdrawalNotReady");
    }
    const amount = BigInt(t.amountStroops);
    if ((await this.chain.tokenBalance(this.d.references.usdcSac, input.account)) < amount) {
      throw new HttpError(409, `this account holds less than the ${tx.amount_in} USDC the anchor asks for`, "InsufficientFunds");
    }
    const args = [scv.address(input.account), scv.muxedAccount(t.anchorAccount, t.memoId), scv.i128(amount)];
    const p = await this.prepare("cashout", 0, input.account, "transfer", args, { amount, label: `USDC transfer to ${this.anchor.domain}`, contractId: this.d.references.usdcSac });
    return { ...p, ...t };
  }

  /** Cash out, step 2: submits the passkey-signed transfer, fee-bumped. */
  async anchorCashoutSubmit(requestId: string, sigJson: WebAuthnSigDataJson): Promise<{ txHash: string; tx: TxInfo }> {
    const p = this.takePending(requestId, "cashout");
    const r = await this.complete(p, sigDataFromJson(sigJson));
    return { txHash: r.hash, tx: txInfo(r) };
  }

  /* ---------------- Circle CCTP (domain 27) ---------------- */

  private cctpCache: { at: number; value: Promise<CctpConfigInfo> } | null = null;

  cctpConfig(): Promise<CctpConfigInfo> {
    if (this.cctpCache && Date.now() - this.cctpCache.at < 60_000) return this.cctpCache.value;
    const c = CCTP_STELLAR_TESTNET;
    const value = (async (): Promise<CctpConfigInfo> => {
      const live: CctpConfigInfo["live"] = { localDomain: null, messengerPaused: null, forwarderMessenger: null, forwarderTransmitter: null, reachable: false, error: null };
      try {
        const [domain, paused, fm, ft] = await Promise.all([
          this.chain.read<number>(c.messageTransmitter, "get_local_domain"),
          this.chain.read<boolean>(c.tokenMessengerMinter, "paused"),
          this.chain.read<string>(c.cctpForwarder, "get_token_messenger_minter"),
          this.chain.read<string>(c.cctpForwarder, "get_message_transmitter"),
        ]);
        Object.assign(live, { localDomain: Number(domain.value), messengerPaused: paused.value === true, forwarderMessenger: fm.value, forwarderTransmitter: ft.value });
        live.reachable = live.localDomain === c.domain && fm.value === c.tokenMessengerMinter && ft.value === c.messageTransmitter;
      } catch (e) {
        live.error = errorMessage(e);
      }
      // Circle's fee for a fast transfer, in basis points; null when Circle does not answer.
      const sourceDomains = await Promise.all(
        CCTP_SOURCE_DOMAINS.map(async (d) => {
          const fees = await this.fetchImpl(`${c.attestationApi}/v2/burn/USDC/fees/${d.domain}/${c.domain}`)
            .then(async (r) => JSON.parse(await r.text()) as { finalityThreshold: number; minimumFee: number }[])
            .catch(() => null);
          const fast = Array.isArray(fees) ? fees.find((f) => f.finalityThreshold === CCTP_FINALITY.fast) : undefined;
          return { ...d, fastFeeBps: typeof fast?.minimumFee === "number" ? fast.minimumFee : null };
        }),
      );
      return {
        domain: c.domain,
        tokenMessengerMinter: c.tokenMessengerMinter,
        messageTransmitter: c.messageTransmitter,
        cctpForwarder: c.cctpForwarder,
        cctpForwarderBytes32: contractToBytes32Hex(c.cctpForwarder),
        attestationApi: c.attestationApi,
        sourceDomains,
        live,
        note: "Burn with depositForBurnWithHook: destinationDomain 27, mintRecipient and destinationCaller = CctpForwarder bytes32, hookData = forwardRecipient (your C... passkey account). The forwarder cannot pay a W... invoice address directly, so the USDC lands in your passkey account and one passkey tap pays the invoice.",
      };
    })();
    this.cctpCache = { at: Date.now(), value };
    value.catch(() => {
      this.cctpCache = null;
    });
    return value;
  }

  async cctpAttestation(sourceDomain: number, txHash: string): Promise<CctpAttestationInfo> {
    let res;
    try {
      res = await this.fetchImpl(cctpAttestationUrl(sourceDomain, txHash), { headers: { accept: "application/json" } });
    } catch (e) {
      throw new HttpError(502, `Circle attestation API is unreachable: ${errorMessage(e)}`, "UpstreamError");
    }
    const text = await res.text();
    let body: { messages?: { status?: string; message?: string; attestation?: string }[]; error?: string } = {};
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      /* non-JSON */
    }
    const messages = (body.messages ?? []).map((m) => {
      let decoded: ReturnType<typeof parseCctpMessage> | null = null;
      try {
        decoded = m.message && m.message !== "0x" ? parseCctpMessage(m.message) : null;
      } catch {
        decoded = null;
      }
      const ready = m.status === "complete" && !!m.attestation && m.attestation !== "PENDING" && decoded?.destinationDomain === CCTP_STELLAR_TESTNET.domain;
      return { status: m.status ?? null, message: m.message ?? null, attestation: m.attestation ?? null, decoded, forwardRecipient: decoded?.body?.forwardRecipient ?? null, readyToReceive: ready };
    });
    return { sourceDomain, txHash, status: res.status, messages, error: res.status === 200 ? null : (body.error ?? text.slice(0, 300)) };
  }

  /**
   * Relays `CctpForwarder.mint_and_forward(message, attestation)`: Circle's
   * attestation authorizes the mint, the forwarder sends the USDC to the
   * `forwardRecipient` in the hook data. Fee-bumped, 0 XLM for the buyer.
   */
  async cctpReceive(input: { message: string; attestation: string }): Promise<CctpReceiveResult> {
    const c = CCTP_STELLAR_TESTNET;
    const m = parseCctpMessage(input.message);
    const fwd = contractToBytes32Hex(c.cctpForwarder);
    if (m.destinationDomain !== c.domain) throw new HttpError(400, `message is for domain ${m.destinationDomain}, not Stellar (27)`, "WrongDomain");
    if (m.destinationCaller !== fwd || m.body?.mintRecipient !== fwd) {
      throw new HttpError(400, "message does not route through the CctpForwarder (mintRecipient and destinationCaller must both be the forwarder)", "NotForwarderMessage");
    }
    const recipient = m.body.forwardRecipient;
    if (!recipient || !isForwardRecipient(recipient)) throw new HttpError(400, "hook data has no valid forwardRecipient", "NoForwardRecipient");
    const args = [scv.bytes(hexToBytes(input.message.replace(/^0x/, ""))), scv.bytes(hexToBytes(input.attestation.replace(/^0x/, "")))];
    try {
      await this.chain.read(c.cctpForwarder, "mint_and_forward", args);
    } catch (e) {
      throw new HttpError(422, `mint_and_forward rejected in simulation: ${errorMessage(e)}`, "CctpReceiveRejected");
    }
    const r = await this.relay(c.cctpForwarder, "mint_and_forward", args);
    this.stateCache = null;
    return { forwardRecipient: recipient, amountStroops: cctpAmountToStellarStroops(BigInt(m.body.amount) - BigInt(m.body.feeExecuted)).toString(), txHash: r.hash, tx: txInfo(r) };
  }

  async refund(id: number, execute: boolean, cancelCode?: string) {
    if (execute) this.requireCancelCode(id, cancelCode);
    await this.readInvoice(id);
    let simulated: { ok: boolean; result: string };
    try {
      const r = await this.chain.read<string>(this.escrowId(), "refund_expired", [scv.u64(id)]);
      simulated = { ok: true, result: `refund_expired would return ${r.value} stroops to the payer` };
    } catch (e) {
      simulated = { ok: false, result: `refund_expired rejected: ${contractErrorName(e)}` };
    }
    if (!execute) return { simulated, executed: null };
    const c = await this.cancel(id, cancelCode);
    return { simulated, executed: { txHash: c.txHash, tx: c.tx, refundedStroops: c.refundedStroops } };
  }

  /** 403 `InvalidCancelCode` unless `cancelCode` is this invoice's HMAC cancel code. */
  private requireCancelCode(id: number, cancelCode: string | undefined): void {
    if (!verifyCancelCode(this.channel.rawSecretKey(), id, cancelCode)) {
      throw new HttpError(403, `cancel code missing or invalid for invoice ${id}`, "InvalidCancelCode");
    }
  }

  /**
   * Creator-authorized `cancel_invoice`: any Draft, Funded or
   * PartiallyReleased invoice created through this API, and only with the
   * invoice's cancel code (returned once by `createInvoice`). Unreleased
   * escrow goes back to the bound payer and the invoice becomes Refunded.
   */
  async cancel(id: number, cancelCode: string | undefined): Promise<CancelResult> {
    this.requireCancelCode(id, cancelCode);
    const inv = await this.readInvoice(id);
    if (inv.status === "Completed" || inv.status === "Refunded") {
      throw new HttpError(409, `invoice ${id} is ${inv.status}; only open invoices can be cancelled`, "InvalidInvoiceState");
    }
    if (inv.creator !== this.channel.publicKey()) {
      const hint = StrKey.isValidContract(inv.creator) ? "; a passkey creator cancels with POST /api/invoices/:id/prepare-cancel and submit-cancel" : "";
      throw new HttpError(403, `invoice ${id} was created by ${inv.creator}; only its creator can cancel it${hint}`, "Unauthorized");
    }
    const r = await this.relay(this.escrowId(), "cancel_invoice", [scv.u64(id)], {}, true);
    this.stateCache = null;
    return { invoiceId: id, txHash: r.hash, tx: txInfo(r), refundedStroops: String(r.returnValue ?? "0"), payer: inv.payer, status: "Refunded", authorizedBy: "relayer-cancel-code" };
  }

  /** Creator-authorized `requote_invoice` for an invoice created through this API, guarded by the same per-invoice code as `cancel`. */
  async requote(id: number, cancelCode: string | undefined): Promise<RequoteResult> {
    this.requireCancelCode(id, cancelCode);
    const inv = await this.readInvoice(id);
    this.assertRequotable(id, inv);
    if (inv.creator !== this.channel.publicKey()) {
      const hint = StrKey.isValidContract(inv.creator) ? "; a passkey creator requotes with POST /api/invoices/:id/prepare-requote and submit-requote" : "";
      throw new HttpError(403, `invoice ${id} was created by ${inv.creator}; only its creator can requote it${hint}`, "Unauthorized");
    }
    return this.requoteResult(id, inv, await this.relay(this.escrowId(), "requote_invoice", [scv.u64(id)], {}, true), "relayer-cancel-code");
  }

  /**
   * Canonical receipt of a funded invoice and its SHA-256 fingerprint. The
   * fingerprint covers on-chain data only (invoice, receipts, splits and the
   * locally derived W... address), so anyone can recompute it from
   * `get_invoice` and `get_receipts`.
   */
  async receipt(id: number): Promise<ReceiptInfo> {
    const d = await this.getInvoice(id);
    if (d.invoice.status === "Draft") {
      throw new HttpError(409, `invoice ${id} is Draft; a verified receipt exists once it is funded`, "ReceiptNotAvailable");
    }
    const receipt = canonicalReceipt(d.invoice, d.receipts, this.escrowId());
    const json = canonicalJson(receipt);
    return {
      invoiceId: id,
      algorithm: "SHA-256",
      version: receipt.version,
      receipt,
      canonicalJson: json,
      sha256: await sha256Hex(json),
      txs: d.txs,
      generatedAt: new Date().toISOString(),
    };
  }

  private readLiveRuns(): HeartbeatRun[] {
    if (!this.liveRunsPath || !existsSync(this.liveRunsPath)) return [];
    try {
      const j = JSON.parse(readFileSync(this.liveRunsPath, "utf8")) as { runs?: unknown };
      return Array.isArray(j.runs) ? (j.runs as HeartbeatRun[]) : [];
    } catch (e) {
      console.warn(`[api] recorded live runs could not be read: ${errorMessage(e)}`);
      return [];
    }
  }

  stats(): Promise<StatsInfo> {
    const now = Date.now();
    if (this.statsCache && now - this.statsCache.at < STATS_CACHE_MS) return this.statsCache.value;
    const value = this.loadStats();
    this.statsCache = { at: now, value };
    value.catch(() => {
      this.statsCache = null;
    });
    return value;
  }

  /** Every paid invoice with its receipts and transactions. */
  async books(): Promise<BookEntry[]> {
    const { next_invoice_id: next } = (await this.chain.read<EscrowStatsJson>(this.escrowId(), "get_stats")).value;
    return this.entriesOf(upTo(next));
  }

  async booksPage(after: number, limit: number): Promise<{ entries: BookEntry[]; next: number | null }> {
    const { next_invoice_id: next } = (await this.chain.read<EscrowStatsJson>(this.escrowId(), "get_stats")).value;
    const rest = upTo(next).filter((id) => id > after);
    const ids = rest.slice(0, limit);
    return { entries: await this.entriesOf(ids), next: rest.length > limit ? ids[limit - 1]! : null };
  }

  private async entriesOf(ids: number[]): Promise<BookEntry[]> {
    return (await this.invoicesOf(ids))
      .filter(({ invoice }) => BigInt(invoice.funded_amount) > 0n)
      .map(({ invoice, receipts }) => {
        const txs = this.txLog.get(Number(invoice.id));
        return { invoice, receipts, txs: { funding: txs?.funding ?? null, releases: { ...txs?.releases } } };
      });
  }

  private readonly closed = new Map<number, { invoice: InvoiceView; receipts: MilestoneReceiptJson[] }>();

  /** Income proofs, once the deployment has the contract for them. */
  get income(): IncomeDesk | null {
    const contractId = this.d.contracts.income?.contractId;
    if (!contractId) return null;
    const { contractor } = this.studio;
    this.incomeDesk ??= new IncomeDesk({
      chain: this.chain,
      contractId,
      books: () => this.books(),
      relay: async (method, args, asStudio) => {
        const r = await this.relay(contractId, method, args, asStudio ? { [contractor.publicKey()]: contractor } : {}, true);
        return { returnValue: r.returnValue, tx: txInfo(r) };
      },
      prepare: (account, args) => this.prepare("income", 0, account, "add", args, { label: "count_income", contractId }),
      value: async (id) => void (await this.callEscrow("value_receipts", [scv.u64(id)])),
      studio: contractor.publicKey(),
    });
    return this.incomeDesk;
  }

  /** Reads only what can still change: an invoice that is completed or refunded, with every receipt valued, stays as it is. */
  private async invoicesOf(ids: number[]): Promise<{ invoice: InvoiceView; receipts: MilestoneReceiptJson[] }[]> {
    const escrow = this.escrowId();
    const open = ids.filter((id) => !this.closed.has(id));
    const fresh = new Map(
      (await readInvoices(this.chain, escrow, open)).map(({ invoice, receipts }) => [Number(invoice.id), { invoice: { ...invoice, muxedAddress: deriveInvoiceAddress(escrow, Number(invoice.id)) }, receipts }]),
    );
    for (const [id, x] of fresh) {
      const settled = x.invoice.status === "Completed" || x.invoice.status === "Refunded";
      if (settled && x.receipts.every((r) => BigInt(r.payout_amount) === 0n || BigInt(r.payout_usd_e7) > 0n)) this.closed.set(id, x);
    }
    return ids.map((id) => this.closed.get(id) ?? fresh.get(id)).filter((x) => x !== undefined);
  }

  private async loadStats(): Promise<StatsInfo> {
    const escrow = this.escrowId();
    const [ledger, fx, stats, passkeyAccounts] = await Promise.all([
      this.chain.latestLedger(),
      this.chain.read<FxHealthJson>(this.d.contracts.fxGuard.contractId, "health").then((r) => r.value),
      this.chain.read<EscrowStatsJson>(escrow, "get_stats").then((r) => r.value),
      this.chain.read<number>(this.d.contracts.accountFactory.contractId, "total_accounts").then((r) => Number(r.value)),
    ]);
    const stored = await this.invoicesOf(upTo(stats.next_invoice_id));
    const invoices = stored.map((s) => s.invoice);
    const tax = taxSplitSummary(
      stored,
      { taxVaults: [this.d.accounts.taxVault], studioOps: [this.d.accounts.studioOps] },
    );

    // Escrow-wide invariant per settlement token: the contract's tracked
    // balance equals the sum of what every invoice still holds.
    const xlmSac = this.d.references.nativeXlmSac;
    const tokens = [...new Set([xlmSac, ...invoices.map((i) => i.pay_token)])];
    const escrowBalance = await Promise.all(
      tokens.map(async (token) => {
        const [tracked, unpaid, balance] = await Promise.all([
          this.chain.read<string>(escrow, "tracked_balance", [scv.address(token)]).then((r) => BigInt(r.value ?? 0)),
          this.chain.read<string>(escrow, "total_held_shares", [scv.address(token)]).then((r) => BigInt(r.value ?? 0)),
          this.chain.tokenBalance(token, escrow).catch(() => null),
        ]);
        const mine = invoices.filter((i) => i.pay_token === token);
        const held = mine.reduce((a, i) => a + BigInt(i.funded_amount) - BigInt(i.released_amount) - BigInt(i.refunded_amount || "0"), unpaid);
        const stranded = tracked >= held ? tracked - held : held - tracked;
        return {
          asset: token === xlmSac ? "XLM" : (mine[0]?.pay_symbol ?? "token"),
          token,
          trackedStroops: tracked.toString(),
          heldStroops: held.toString(),
          unallocatedStroops: balance === null || balance < tracked ? "0" : (balance - tracked).toString(),
          strandedStroops: stranded.toString(),
          invariantHolds: stranded === 0n,
        };
      }),
    );
    const stranded = escrowBalance.reduce((a, b) => a + BigInt(b.strandedStroops), tax.strandedStroops);

    const byStatus: Record<string, number> = { Draft: 0, Funded: 0, PartiallyReleased: 0, Completed: 0, Refunded: 0 };
    for (const i of invoices) byStatus[i.status] = (byStatus[i.status] ?? 0) + 1;

    const entries = this.d.ttl?.entries ?? [];
    const minEntry = entries.reduce<(typeof entries)[number] | null>((m, e) => (!m || e.liveUntilLedger < m.liveUntilLedger ? e : m), null);
    const remaining = minEntry ? Math.max(0, minEntry.liveUntilLedger - ledger.sequence) : 0;

    const reflector = reflectorSnapshotOf(fx);
    const snapshot: StatsSnapshot = {
      version: STATS_VERSION,
      network: "stellar-testnet",
      ledger,
      contracts: { escrow, accountFactory: this.d.contracts.accountFactory.contractId, fxGuard: this.d.contracts.fxGuard.contractId },
      passkeyAccounts,
      invoices: {
        total: Number(stats.total_invoices),
        funded: Number(stats.funded_invoices),
        completed: Number(stats.completed_invoices),
        refunded: Number(stats.refunded_invoices),
        milestonesReleased: Number(stats.milestones_released),
        directReconciliations: Number(stats.direct_reconciliations),
        nextInvoiceId: String(stats.next_invoice_id),
        byStatus,
      },
      totalSettledUsdE7: String(stats.total_funded_usd_e7),
      escrowBalance,
      strandedStroops: stranded.toString(),
      ttl: {
        entries: entries.length,
        minLiveUntilLedger: minEntry?.liveUntilLedger ?? 0,
        ledgersRemaining: remaining,
        estimatedExpiry: minEntry?.estimatedExpiry ?? "",
        status: !minEntry ? "UNKNOWN" : remaining === 0 ? "EXPIRED" : remaining < TTL_WARN_LEDGERS ? "EXPIRING" : "OK",
      },
      reflector: { ...reflector, fingerprint: await reflectorFingerprint(reflector) },
    };

    const fileRuns = this.readLiveRuns();
    const runs = await Promise.all(
      [...fileRuns, ...this.sessionRuns].map(async (r) => ({ ...r, fingerprintValid: await verifyHeartbeatRun(r).catch(() => false) })),
    );
    return {
      algorithm: "SHA-256",
      snapshot,
      sha256: await fingerprintOf(snapshot),
      heartbeat: {
        file: "deployments/live-runs.json",
        recorded: fileRuns.length,
        session: this.sessionRuns.length,
        validFingerprints: runs.filter((r) => r.fingerprintValid).length,
        passing: runs.filter((r) => r.pass).length,
        runs,
      },
      generatedAt: new Date().toISOString(),
    };
  }

  /** One live read-only heartbeat run (0 XLM), kept in memory and listed by `stats()`. */
  async audit(): Promise<AuditReport> {
    const report = await auditEscrow(this.chain, this.escrowId());
    if (!report.ok) console.error(`[api] the escrow's books do not add up at ledger ${report.ledger}`);
    return report;
  }

  /** Events of the escrow contract since `startLedger`. */
  invoiceEvents(startLedger: number) {
    return readInvoiceEvents(this.chain, this.escrowId(), startLedger);
  }

  async statsCheck(): Promise<HeartbeatRun> {
    const run = await runLiveHeartbeat({
      chain: this.chain,
      deployment: this.d,
      run: this.readLiveRuns().length + this.sessionRuns.length + 1,
      source: "api",
      passkey: this.demo,
    });
    if (!run.pass) console.error(`[api] live check failed: ${run.passed} of ${run.checks.length} checks passed`);
    this.sessionRuns.push(run);
    if (this.sessionRuns.length > MAX_SESSION_RUNS) this.sessionRuns.shift();
    this.statsCache = null;
    return run;
  }

  async selfTest(): Promise<SelfTestResult> {
    const started = Date.now();
    const checks: SelfTestCheck[] = [];
    const run = async (id: string, name: string, fn: () => Promise<string>): Promise<void> => {
      const t = Date.now();
      try {
        checks.push({ id, name, pass: true, value: await fn(), ms: Date.now() - t });
      } catch (e) {
        checks.push({ id, name, pass: false, value: contractErrorName(e), ms: Date.now() - t });
        console.error(`[api] self-test "${name}" failed: ${contractErrorName(e)}`);
      }
    };

    await run("reflector", "Reflector EUR/USD, USDC and XLM, cross-checked against Chainlink and RedStone", async () => {
      const h = (await this.chain.read<FxHealthJson>(this.d.contracts.fxGuard.contractId, "health")).value;
      if (h.stale) throw new Error("oracle prices are stale");
      if (!h.usdc_depeg_healthy) throw new Error("USDC depeg guard tripped");
      if (h.diverged) throw new Error("Reflector and its second source diverge beyond the guard");
      const f = (v: string): string => (Number(v) / 1e7).toFixed(4);
      return `EUR/USD $${f(h.eur_usd_e7)} (fiat feed), USDC $${f(h.usdc_usd_e7)}, XLM $${f(h.xlm_usd_e7)}, peg healthy; Chainlink EUR $${f(h.secondary_eur_usd_e7)} (${h.eur_deviation_bps} bps apart), RedStone XLM $${f(h.secondary_xlm_usd_e7)} (${h.xlm_deviation_bps} bps apart), limit ${h.max_deviation_bps}`;
    });

    await run("muxed", "CAP-84 W... invoice lookup", async () => {
      const id = this.d.invoices[0]?.invoiceId ?? 1001;
      const w = deriveInvoiceAddress(this.escrowId(), id);
      const parsed = parseInvoiceAddress(w);
      const local = decodeMuxedContractLocal(w);
      if (parsed.invoiceId !== String(id) || local.invoiceId !== String(id) || parsed.contractId !== this.escrowId()) {
        throw new Error("W address did not round-trip");
      }
      const inv = await this.readInvoice(Number(parsed.invoiceId));
      return `${w.slice(0, 8)}...${w.slice(-6)} resolves to invoice #${inv.id} (${inv.status})`;
    });

    await run("webauthn", "On-chain WebAuthn secp256r1 verification", async () => {
      const pk = await createSoftwarePasskey(DEMO_RP_ID);
      const pinned = scv.bytes(await rpIdHash(DEMO_RP_ID));
      const challenge = globalThis.crypto.getRandomValues(new Uint8Array(32));
      const sig = await signWithSoftwarePasskey(pk, challenge);
      const wrong = Uint8Array.from(challenge);
      wrong[0] = wrong[0]! ^ 0xff;
      // Same key and challenge, but signed for a phishing relying party.
      const phishing = await signWithSoftwarePasskey({ ...pk, rpId: "paidmark-login.evil" }, challenge);
      const factory = this.d.contracts.accountFactory.contractId;
      const rejection = (args: xdr.ScVal[]): Promise<string> =>
        this.chain.read(factory, "verify_assertion", args).then(
          () => "accepted",
          (e: unknown) => contractErrorName(e),
        );
      const [ok, badChallenge, badRp] = await Promise.all([
        this.chain.read<boolean>(factory, "verify_assertion", [scv.bytes(pk.publicKey), scv.bytes(challenge), buildWebAuthnSigScVal(sig), pinned]),
        rejection([scv.bytes(pk.publicKey), scv.bytes(wrong), buildWebAuthnSigScVal(sig), pinned]),
        rejection([scv.bytes(pk.publicKey), scv.bytes(challenge), buildWebAuthnSigScVal(phishing), pinned]),
      ]);
      if (ok.value !== true) throw new Error("verify_assertion returned false");
      if (badChallenge !== "ChallengeMismatch") throw new Error(`wrong challenge was not rejected (${badChallenge})`);
      if (badRp !== "RpIdMismatch") throw new Error(`wrong RP ID was not rejected (${badRp})`);
      return `RP-ID-pinned assertion verified (${ok.cpuInstructions.toLocaleString("en-US")} CPU instructions), wrong challenge rejected, wrong-origin assertion rejected (RpIdMismatch #26)`;
    });

    await run("slippage", "Slippage guard rejection (SlippageExceeded)", async () => {
      try {
        // Built like every real invoice, so this check follows the contract's signature.
        const input: CreateInvoiceInput = { reference: "self-test", currency: "EUR", amount: "10", pay: "XLM", slippageBps: 1_001, expiryDays: 1, milestones: [{ label: "All", bps: 10_000 }], splits: [{ recipient: this.d.accounts.taxVault, bps: 10_000 }] };
        await this.chain.read(this.escrowId(), "create_invoice", await this.invoiceArgs(this.channel.publicKey(), input));
      } catch (e) {
        const name = contractErrorName(e);
        if (name === "SlippageExceeded") return "simulated create_invoice with a 1,001 bps guard: rejected with SlippageExceeded (#15)";
        throw new Error(`unexpected error ${name}`);
      }
      throw new Error("over-limit slippage guard was accepted");
    });

    await run("feebump", "Fee-bump sponsor readiness", async () => {
      const j = await horizonAccount(this.d.horizonUrl, this.sponsor.publicKey());
      if (!j) throw new Error("sponsor account not found");
      const bal = Number(j.balances.find((b) => b.asset_type === "native")?.balance ?? 0);
      if (bal < MIN_SPONSOR_XLM) throw new Error(`sponsor balance ${bal} XLM is too low`);
      const acct = await this.chain.server.getAccount(this.channel.publicKey());
      const inner = new TransactionBuilder(acct, { fee: "100", networkPassphrase: TESTNET.networkPassphrase })
        .addOperation(Operation.bumpSequence({ bumpTo: "0" }))
        .setTimeout(30)
        .build();
      inner.sign(this.channel);
      const fb = TransactionBuilder.buildFeeBumpTransaction(this.sponsor, "200", inner, TESTNET.networkPassphrase);
      fb.sign(this.sponsor);
      if (fb.feeSource !== this.sponsor.publicKey()) throw new Error("fee source mismatch");
      return `sponsor ${this.sponsor.publicKey().slice(0, 6)}... holds ${bal.toFixed(2)} XLM, FeeBumpTransaction signed (not submitted), user fee 0 XLM`;
    });

    const passed = checks.filter((c) => c.pass).length;
    return { pass: passed === checks.length, passed, total: checks.length, elapsedMs: Date.now() - started, xlmSpent: "0", checks };
  }
}
