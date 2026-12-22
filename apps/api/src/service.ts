/**
 * Live Testnet implementation of the Waybill API.
 *
 * Every write goes through the gasless sponsor relayer: the inner
 * transaction's source is a relayer channel account and it is wrapped in a
 * `FeeBumpTransaction` whose fee source is the sponsor. Passkey accounts
 * therefore never hold XLM for fees.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  STATS_VERSION,
  canonicalJson,
  canonicalReceipt,
  fingerprintOf,
  reflectorFingerprint,
  runLiveHeartbeat,
  sha256Hex,
  taxSplitSummary,
  verifyHeartbeatRun,
  type HeartbeatRun,
  CURRENCY_SYMBOL,
  Keypair,
  Operation,
  StrKey,
  TESTNET,
  TransactionBuilder,
  WaybillContractError,
  WaybillStellar,
  buildWebAuthnSigScVal,
  bytesToHex,
  createSoftwarePasskey,
  decodeMuxedContractLocal,
  rpIdHash,
  deriveInvoiceAddress,
  errorMessage,
  friendbotFund,
  friendbotMergeInto,
  fromE7,
  nativeBalanceStroops,
  hexToBytes,
  importSoftwarePasskey,
  parseInvoiceAddress,
  scv,
  sigDataFromJson,
  signWithSoftwarePasskey,
  toE7,
  validateBps,
  type Deployment,
  type EscrowStatsJson,
  type FxHealthJson,
  type FxQuoteJson,
  type InvoiceJson,
  type InvokeResult,
  type AuthSigner,
  type MilestoneReceiptJson,
  type PasskeyAuthSigner,
  type PendingInvocation,
  type SoftwarePasskey,
  type WebAuthnSigDataJson,
  type xdr,
} from "@waybill/sdk";
import {
  HttpError,
  type ApiService,
  type CreateInvoiceInput,
  type HealthInfo,
  type InvoiceDetail,
  type InvoiceView,
  type PrepareInfo,
  type ReceiptInfo,
  type ReconcileInput,
  type ReconcileResult,
  type SelfTestCheck,
  type SelfTestResult,
  type StateInfo,
  type StatsInfo,
  type StatsSnapshot,
  type TxInfo,
} from "./types.js";

const STATE_CACHE_MS = 4_000;
const STATS_CACHE_MS = 15_000;
/** Invoices scanned for the stats invariant (ids 1001 onward). */
const STATS_MAX_INVOICES = 300;
/** Heartbeat runs triggered through `POST /api/stats/check`, kept in memory only. */
const MAX_SESSION_RUNS = 50;
/** About 7 days of 5-second ledgers. */
const TTL_WARN_LEDGERS = 120_960;
const PENDING_TTL_MS = 5 * 60_000;
const PASSKEY_FUND_XLM = "300";
const MIN_SPONSOR_XLM = 50;
/** `fund-demo` tops the demo payer up when it holds less than the quote plus this buffer. */
const DEMO_PAYER_BUFFER_XLM = "50";
/** Top-ups bring the demo payer to the quote plus this amount. */
const DEMO_PAYER_TARGET_XLM = "500";
/** The sponsor is refilled with a Friendbot merge before a top-up would drop it below this. */
const SPONSOR_FLOOR_XLM = "1000";
/** RP ID of server-held software passkeys; their accounts pin SHA-256 of it. */
export const DEMO_RP_ID = "waybill.local";

interface InvoiceTxs {
  funding: string | null;
  releases: Record<string, string>;
}

type Log = (msg: string) => void;

interface Pending {
  action: "fund" | "release";
  invoiceId: number;
  invocation: PendingInvocation;
  expires: number;
}

/** Serializes submissions so the relayer channel never races its sequence number. */
class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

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

function contractErrorName(e: unknown): string {
  if (e instanceof WaybillContractError) return e.errorName ?? e.message;
  return errorMessage(e);
}

export interface LiveServiceOptions {
  deployment: Deployment;
  sponsorSecret?: string;
  channelSecret?: string;
  demoPayerAccount?: string;
  demoPayerPasskeyB64?: string;
  /** Testnet G... secret of the wallet that plays an external SEP-0007 payer. Ephemeral when unset. */
  externalPayerSecret?: string;
  /** `deployments/live-runs.json`, written by `scripts/run-live-heartbeat.mjs`. */
  liveRunsPath?: string;
  log?: Log;
}

export class LiveService implements ApiService {
  readonly d: Deployment;
  readonly chain: WaybillStellar;
  private sponsor: Keypair;
  private channel: Keypair;
  private readonly ephemeral: { sponsor: boolean; channel: boolean };
  private demo: { account: string; passkey: SoftwarePasskey } | null = null;
  private demoInit: Promise<void> | null = null;
  private readonly demoEnv: { account?: string; passkeyB64?: string };
  private readonly external: Keypair;
  private readonly externalEphemeral: boolean;
  private externalReady: Promise<void> | null = null;
  private readonly lock = new Mutex();
  private readonly pending = new Map<string, Pending>();
  private stateCache: { at: number; value: Promise<StateInfo> } | null = null;
  private readonly log: Log;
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
    this.ephemeral = { sponsor: !opts.sponsorSecret, channel: !opts.channelSecret };
    this.sponsor = opts.sponsorSecret ? Keypair.fromSecret(opts.sponsorSecret) : Keypair.random();
    this.channel = opts.channelSecret ? Keypair.fromSecret(opts.channelSecret) : Keypair.random();
    this.demoEnv = { account: opts.demoPayerAccount, passkeyB64: opts.demoPayerPasskeyB64 };
    this.externalEphemeral = !opts.externalPayerSecret;
    this.external = opts.externalPayerSecret ? Keypair.fromSecret(opts.externalPayerSecret) : Keypair.random();
    this.chain = new WaybillStellar({ rpcUrl: this.d.rpcUrl, readSource: this.channel.publicKey() });
    for (const p of this.d.proofs) {
      if (!p.invoiceId) continue;
      const rec = p.receipt as { milestone_index?: number } | undefined;
      if (rec && typeof rec.milestone_index === "number") this.noteTx(p.invoiceId, "release", p.txHash, rec.milestone_index);
      else if (/deposit_for_invoice|token\.transfer/.test(p.title)) this.noteTx(p.invoiceId, "funding", p.txHash);
    }
  }

  private noteTx(invoiceId: number, kind: "funding" | "release", hash: string, milestone?: number): void {
    const entry = this.txLog.get(invoiceId) ?? { funding: null, releases: {} };
    if (kind === "funding") entry.funding ??= hash;
    else if (milestone !== undefined) entry.releases[String(milestone)] = hash;
    this.txLog.set(invoiceId, entry);
  }

  /** Funds ephemeral keys via Friendbot and loads the demo payer passkey. */
  async init(): Promise<void> {
    for (const [name, kp, eph] of [
      ["sponsor", this.sponsor, this.ephemeral.sponsor],
      ["relayer channel", this.channel, this.ephemeral.channel],
    ] as const) {
      if (eph || !(await this.accountExists(kp.publicKey()))) {
        await friendbotFund(kp.publicKey());
        this.log(`${eph ? "ephemeral " : ""}${name} funded by Friendbot: ${kp.publicKey()}`);
      } else {
        this.log(`${name}: ${kp.publicKey()}`);
      }
    }
    if (this.demoEnv.account && this.demoEnv.passkeyB64) {
      const exported = JSON.parse(Buffer.from(this.demoEnv.passkeyB64, "base64").toString("utf8"));
      this.demo = { account: this.demoEnv.account, passkey: await importSoftwarePasskey(exported) };
      this.log(`demo payer passkey account: ${this.demo.account}`);
    } else {
      this.log("no demo payer passkey configured; one is created on first demo payment");
    }
  }

  private async accountExists(pub: string): Promise<boolean> {
    const res = await fetch(`${this.d.horizonUrl}/accounts/${pub}`);
    return res.ok;
  }

  private async ensureDemoPayer(): Promise<{ account: string; passkey: SoftwarePasskey }> {
    if (this.demo) return this.demo;
    this.demoInit ??= (async () => {
      const passkey = await createSoftwarePasskey("waybill.local");
      const r = await this.relay(this.d.contracts.accountFactory.contractId, "deploy_passkey_account", [
        scv.bytes(passkey.credentialId),
        scv.bytes(passkey.publicKey),
        scv.option(null),
        scv.bytes(await rpIdHash(DEMO_RP_ID)),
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

  /** Relayer-sourced, sponsor fee-bumped invocation. */
  private relay(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    signers: Record<string, AuthSigner> = {},
  ): Promise<InvokeResult> {
    return this.lock.run(() =>
      this.chain.invoke({ source: this.channel, feeBump: this.sponsor, contractId, method, args, signers }),
    );
  }

  /** Sends Testnet XLM settlement funds (not fees) from the sponsor. */
  private async topUp(to: string, amount: bigint): Promise<string> {
    await this.ensureSponsorXlm(amount);
    const r = await this.lock.run(() => this.chain.transfer(TESTNET.nativeSac, this.sponsor, to, amount));
    return r.hash;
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

  private escrowId(): string {
    return this.d.contracts.escrow.contractId;
  }

  private async readInvoice(id: number): Promise<InvoiceView> {
    try {
      const inv = (await this.chain.read<InvoiceJson>(this.escrowId(), "get_invoice", [scv.u64(id)])).value;
      return { ...inv, muxedAddress: deriveInvoiceAddress(this.escrowId(), id) };
    } catch (e) {
      if (e instanceof WaybillContractError && e.errorName === "InvoiceNotFound") {
        throw new HttpError(404, `invoice ${id} not found`, "InvoiceNotFound");
      }
      throw e;
    }
  }

  private async liveQuote(id: number): Promise<FxQuoteJson> {
    return (await this.chain.read<FxQuoteJson>(this.escrowId(), "quote_invoice", [scv.u64(id)])).value;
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

  private payTokenFor(pay: "XLM" | "USDC"): string {
    return pay === "XLM" ? this.d.references.nativeXlmSac : this.d.references.usdcSac;
  }

  /** Makes sure `holder` can cover `amount` of the invoice's settlement asset. */
  private async ensureSettlementFunds(holder: string, inv: InvoiceView, amount: bigint): Promise<string | null> {
    const bal = await this.chain.tokenBalance(inv.pay_token, holder);
    if (bal >= amount) return null;
    if (inv.pay_symbol !== "XLM") {
      throw new HttpError(
        409,
        `payer holds ${bal} USDC stroops but needs ${amount}; the Testnet demo can only top up XLM. Fund the passkey account with Testnet USDC first.`,
        "InsufficientUsdc",
      );
    }
    const need = amount - bal + toE7("5");
    return this.topUp(holder, need);
  }

  private purgePending(): void {
    const now = Date.now();
    for (const [k, v] of this.pending) if (v.expires < now) this.pending.delete(k);
  }

  /* ------------------------------------------------------------ */

  health(): HealthInfo {
    return {
      ok: true,
      protocolVersion: 30,
      network: "testnet",
      sponsorPublicKey: this.sponsor.publicKey(),
      channelPublicKey: this.channel.publicKey(),
      demoPayerAccount: this.demo?.account ?? null,
      externalWalletAccount: this.external.publicKey(),
      contracts: {
        fxGuard: this.d.contracts.fxGuard.contractId,
        accountFactory: this.d.contracts.accountFactory.contractId,
        escrow: this.escrowId(),
        passkeyAccountWasmHash: this.d.contracts.passkeyAccount.wasmHash,
        reflectorOracle: this.d.references.reflectorOracle,
        nativeXlmSac: this.d.references.nativeXlmSac,
        usdcSac: this.d.references.usdcSac,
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
    const invoices = (await Promise.all(ids.map((id) => this.readInvoice(id).catch(() => null)))).filter(
      (x): x is InvoiceView => x !== null,
    );
    const [sponsorBal, demoBal] = await Promise.all([
      fetch(`${this.d.horizonUrl}/accounts/${this.sponsor.publicKey()}`)
        .then(async (r) => (r.ok ? ((await r.json()) as { balances: { asset_type: string; balance: string }[] }) : null))
        .then((j) => j?.balances.find((b) => b.asset_type === "native")?.balance ?? null)
        .catch(() => null),
      this.demo ? this.xlmBalance(this.demo.account).then(String).catch(() => null) : Promise.resolve(null),
    ]);
    const { deployedAt, deployer, contracts, references, accounts, proofs, setupTransactions, config, passkeyPreview, rpIdPinning, ttl } = this.d;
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
      demoPayer: { account: this.demo?.account ?? null, xlmBalanceStroops: demoBal },
      externalWallet: { account: this.external.publicKey() },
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
        invoices: this.d.invoices,
      },
      fetchedAt: new Date().toISOString(),
    };
  }

  async quote(currency: "EUR" | "USD", amount: string, pay: "XLM" | "USDC") {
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
    if (invoice.status === "Draft") {
      try {
        liveQuote = await this.liveQuote(id);
      } catch (e) {
        liveQuoteError = contractErrorName(e);
      }
    }
    const txs = this.txLog.get(id) ?? { funding: null, releases: {} };
    return { invoice, receipts, liveQuote, liveQuoteError, txs: { funding: txs.funding, releases: { ...txs.releases } } };
  }

  async deployPasskey(input: { credentialIdHex: string; publicKeyHex65: string; fundTestXlm: boolean; rpId?: string }) {
    const credentialId = hexToBytes(input.credentialIdHex);
    const publicKey = hexToBytes(input.publicKeyHex65);
    const pinned = input.rpId ? await rpIdHash(input.rpId) : null;
    const rpIdHashHex = pinned ? bytesToHex(pinned) : null;
    const factory = this.d.contracts.accountFactory.contractId;
    const existing = (
      await this.chain.read<string | null>(factory, "get_account", [scv.bytes(credentialId), scv.bytes(publicKey)])
    ).value;
    if (existing) {
      return {
        accountAddress: existing,
        alreadyExisted: true,
        rpIdHashHex,
        tx: null,
        txHash: null,
        feeSponsoredStroops: null,
        fundingTxHash: null,
        fundedXlm: null,
      };
    }
    const r = await this.relay(factory, "deploy_passkey_account", [
      scv.bytes(credentialId),
      scv.bytes(publicKey),
      scv.option(null),
      scv.option(pinned ? scv.bytes(pinned) : null),
    ]);
    const accountAddress = r.returnValue as string;
    let fundingTxHash: string | null = null;
    if (input.fundTestXlm) fundingTxHash = await this.topUp(accountAddress, toE7(PASSKEY_FUND_XLM));
    this.stateCache = null;
    return {
      accountAddress,
      alreadyExisted: false,
      rpIdHashHex,
      tx: txInfo(r),
      txHash: r.hash,
      feeSponsoredStroops: r.feeChargedStroops,
      fundingTxHash,
      fundedXlm: input.fundTestXlm ? PASSKEY_FUND_XLM : null,
    };
  }

  async verifyPasskey(input: { accountAddress?: string; publicKeyHex65?: string; rpId?: string; challengeHex32: string } & WebAuthnSigDataJson) {
    const sig = sigDataFromJson(input);
    const challenge = hexToBytes(input.challengeHex32);
    const sigVal = buildWebAuthnSigScVal(sig);
    try {
      if (input.accountAddress) {
        const r = await this.chain.read<boolean>(input.accountAddress, "verify_assertion_preview", [scv.bytes(challenge), sigVal]);
        return { verified: r.value === true, cpuInstructions: r.cpuInstructions, method: "waybill-passkey-account.verify_assertion_preview", contractId: input.accountAddress };
      }
      const factory = this.d.contracts.accountFactory.contractId;
      const r = await this.chain.read<boolean>(factory, "verify_assertion", [
        scv.bytes(hexToBytes(input.publicKeyHex65!)),
        scv.bytes(challenge),
        sigVal,
        scv.option(input.rpId ? scv.bytes(await rpIdHash(input.rpId)) : null),
      ]);
      return { verified: r.value === true, cpuInstructions: r.cpuInstructions, method: "waybill-account-factory.verify_assertion", contractId: factory };
    } catch (e) {
      throw new HttpError(422, `on-chain verification rejected the assertion: ${contractErrorName(e)}`, "VerificationFailed");
    }
  }

  async createInvoice(input: CreateInvoiceInput) {
    const msErr = validateBps(input.milestones.map((m) => m.bps));
    if (msErr) throw new HttpError(400, `milestones: ${msErr}`);
    const splits = input.splits ?? [
      { recipient: this.d.accounts.contractorPasskeyAccount, bps: 8000 },
      { recipient: this.d.accounts.taxVault, bps: 1500 },
      { recipient: this.d.accounts.studioOps, bps: 500 },
    ];
    const spErr = validateBps(splits.map((s) => s.bps));
    if (spErr) throw new HttpError(400, `splits: ${spErr}`);
    if (new Set(splits.map((s) => s.recipient)).size !== splits.length) throw new HttpError(400, "splits: duplicate recipient");
    const expiry = Math.floor(Date.now() / 1000) + input.expiryDays * 86_400;
    const r = await this.relay(this.escrowId(), "create_invoice", [
      scv.address(this.channel.publicKey()),
      scv.option(input.payer ? scv.address(input.payer) : null),
      scv.string(input.reference),
      scv.symbol(CURRENCY_SYMBOL[input.currency]),
      scv.i128(toE7(input.amount)),
      scv.address(this.payTokenFor(input.pay)),
      scv.symbol(input.pay),
      scv.u32(input.slippageBps),
      scv.u64(expiry),
      scv.vec(input.milestones.map((m) => scv.struct({ label: scv.string(m.label), bps: scv.u32(m.bps) }))),
      scv.vec(splits.map((s) => scv.struct({ recipient: scv.address(s.recipient), bps: scv.u32(s.bps) }))),
    ]);
    const invoiceId = Number(r.returnValue);
    this.stateCache = null;
    return {
      invoiceId,
      muxedAddress: deriveInvoiceAddress(this.escrowId(), invoiceId),
      txHash: r.hash,
      tx: txInfo(r),
      quote: await this.liveQuote(invoiceId),
    };
  }

  async fundDemo(id: number) {
    const demo = await this.ensureDemoPayer();
    const inv = await this.readInvoice(id);
    if (inv.status !== "Draft") throw new HttpError(409, `invoice ${id} is ${inv.status}, not Draft`, "InvalidInvoiceState");
    if (inv.payer && inv.payer !== demo.account) {
      throw new HttpError(409, `invoice ${id} is bound to payer ${inv.payer}; pay with that passkey instead`, "Unauthorized");
    }
    const amount = BigInt((await this.liveQuote(id)).pay_amount_stroops);
    const topUpTxHash =
      inv.pay_symbol === "XLM"
        ? await this.ensureDemoPayerXlm(demo.account, amount)
        : await this.ensureSettlementFunds(demo.account, inv, amount);
    const w = deriveInvoiceAddress(this.escrowId(), id);
    const r = await this.relay(
      this.escrowId(),
      "deposit_for_invoice",
      [scv.address(demo.account), scv.address(w), scv.i128(amount)],
      { [demo.account]: this.passkeySigner(demo.passkey) },
    );
    const after = r.returnValue as InvoiceJson;
    this.noteTx(id, "funding", r.hash);
    this.stateCache = null;
    return {
      txHash: r.hash,
      tx: txInfo(r),
      muxedAddress: w,
      fundedStroops: after.funded_amount,
      lockedRate: after.locked_fx_rate_e7,
      topUpTxHash,
    };
  }

  async fundPrepare(id: number, payer: string): Promise<PrepareInfo> {
    if (!(await this.isPasskeyAccount(payer))) throw new HttpError(400, "payer must be a deployed waybill-passkey-account (C...)");
    const inv = await this.readInvoice(id);
    if (inv.status !== "Draft") throw new HttpError(409, `invoice ${id} is ${inv.status}, not Draft`, "InvalidInvoiceState");
    if (inv.payer && inv.payer !== payer) throw new HttpError(409, `invoice ${id} is bound to payer ${inv.payer}`, "Unauthorized");
    const amount = BigInt((await this.liveQuote(id)).pay_amount_stroops);
    await this.ensureSettlementFunds(payer, inv, amount);
    const w = deriveInvoiceAddress(this.escrowId(), id);
    return this.prepare("fund", id, payer, "deposit_for_invoice", [scv.address(payer), scv.address(w), scv.i128(amount)], amount);
  }

  async releasePrepare(id: number, milestoneIndex: number): Promise<PrepareInfo> {
    const inv = await this.readInvoice(id);
    if (inv.status !== "Funded" && inv.status !== "PartiallyReleased") {
      throw new HttpError(409, `invoice ${id} is ${inv.status}; only funded invoices can release`, "InvalidInvoiceState");
    }
    if (!inv.payer || !(await this.isPasskeyAccount(inv.payer))) {
      throw new HttpError(409, `invoice ${id} payer is not a passkey account`, "Unauthorized");
    }
    if (milestoneIndex >= inv.milestones.length) throw new HttpError(400, "milestone index out of range", "InvalidMilestoneIndex");
    if (inv.released[milestoneIndex]) throw new HttpError(409, "milestone already released", "MilestoneAlreadyReleased");
    return this.prepare("release", id, inv.payer, "release_milestone", [scv.u64(id), scv.u32(milestoneIndex)]);
  }

  private async prepare(
    action: "fund" | "release",
    invoiceId: number,
    signer: string,
    method: string,
    args: xdr.ScVal[],
    amount?: bigint,
  ): Promise<PrepareInfo> {
    this.purgePending();
    let invocation: PendingInvocation;
    try {
      invocation = await this.chain.prepareInvoke(
        { source: this.channel, feeBump: this.sponsor, contractId: this.escrowId(), method, args },
        signer,
      );
    } catch (e) {
      throw new HttpError(422, `simulation rejected ${method}: ${contractErrorName(e)}`, "SimulationFailed");
    }
    const requestId = randomUUID();
    this.pending.set(requestId, { action, invoiceId, invocation, expires: Date.now() + PENDING_TTL_MS });
    return {
      requestId,
      challengeHex32: bytesToHex(invocation.payload),
      signer,
      action: `${method}(${invoiceId})`,
      expiresAtLedger: invocation.validUntil,
      amountStroops: amount?.toString(),
    };
  }

  async submitPrepared(requestId: string, sigJson: WebAuthnSigDataJson) {
    this.purgePending();
    const p = this.pending.get(requestId);
    if (!p) throw new HttpError(404, "unknown or expired request id", "RequestExpired");
    this.pending.delete(requestId);
    const sig = sigDataFromJson(sigJson);
    const r = await this.lock.run(() => this.chain.completeInvoke(p.invocation, sig));
    if (p.action === "fund") this.noteTx(p.invoiceId, "funding", r.hash);
    else this.noteTx(p.invoiceId, "release", r.hash, (r.returnValue as { milestone_index?: number } | null)?.milestone_index);
    this.stateCache = null;
    return { action: p.action, txHash: r.hash, tx: txInfo(r), result: r.returnValue };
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
    const r = await this.relay(this.escrowId(), "release_milestone", [scv.u64(id), scv.u32(milestoneIndex)], signers);
    this.noteTx(id, "release", r.hash, milestoneIndex);
    this.stateCache = null;
    return { txHash: r.hash, tx: txInfo(r), receipt: r.returnValue };
  }

  /**
   * Memo-less external wallet funding: a plain SAC transfer to the invoice's
   * `W...` address, locked into the invoice by
   * `reconcile_direct_muxed_deposit`. Permissionless when the invoice has a
   * bound payer. Without one, the payer must authorize, which this API can
   * only do for its own server-held external wallet.
   */
  async reconcile(id: number, input: ReconcileInput): Promise<ReconcileResult> {
    const inv = await this.readInvoice(id);
    if (inv.status !== "Draft") throw new HttpError(409, `invoice ${id} is ${inv.status}, not Draft`, "InvalidInvoiceState");
    const w = deriveInvoiceAddress(this.escrowId(), id);
    const extPub = this.external.publicKey();
    const payer = inv.payer ?? (input.mode === "simulate-external" ? extPub : input.payer);
    if (!payer) {
      throw new HttpError(400, `invoice ${id} has no bound payer; pass the payer address that sent the transfer`, "PayerRequired");
    }
    if (input.payer && input.payer !== payer) {
      throw new HttpError(409, `invoice ${id} is bound to payer ${inv.payer}, not ${input.payer}`, "Unauthorized");
    }
    if (input.mode === "simulate-external" && payer !== extPub) {
      throw new HttpError(409, `invoice ${id} is bound to payer ${payer}; only that wallet can send its deposit`, "Unauthorized");
    }
    if (!inv.payer && payer !== extPub) {
      throw new HttpError(
        409,
        `invoice ${id} has no bound payer, so ${payer} must sign reconcile_direct_muxed_deposit itself (stellar contract invoke --id ${this.escrowId()} --source-account <payer> -- reconcile_direct_muxed_deposit --invoice_id ${id} --payer ${payer})`,
        "PayerSignatureRequired",
      );
    }
    const signers: Record<string, AuthSigner> = inv.payer ? {} : { [extPub]: this.external };
    const args = [scv.u64(id), scv.address(payer)];
    const simulate = () =>
      this.chain.read(this.escrowId(), "reconcile_direct_muxed_deposit", args).then(
        () => null,
        (e: unknown) => contractErrorName(e),
      );

    let transfer: ReconcileResult["transfer"] = null;
    if (input.mode === "simulate-external") {
      if (inv.pay_symbol !== "XLM") {
        throw new HttpError(409, `invoice ${id} settles in ${inv.pay_symbol}; the demo external wallet only holds Testnet XLM`, "InsufficientUsdc");
      }
      const ext = await this.ensureExternalWallet();
      const send = async (amount: bigint) => {
        const bal = await this.xlmBalance(extPub);
        if (bal < amount + toE7("5")) await this.topUp(extPub, amount + toE7("10") - bal);
        return this.lock.run(() => this.chain.transfer(TESTNET.nativeSac, ext, w, amount));
      };
      const amount = BigInt((await this.liveQuote(id)).pay_amount_stroops);
      const t = await send(amount);
      let sent = amount;
      transfer = { txHash: t.hash, explorerUrl: t.explorerUrl, amountStroops: sent.toString(), memo: null };
      this.noteTx(id, "funding", t.hash);
      // Reflector may tick between the transfer and the reconcile; cover the gap once.
      if ((await simulate()) === "AmountTooLow") {
        const live = BigInt((await this.liveQuote(id)).pay_amount_stroops);
        if (live > sent) {
          await send(live - sent);
          sent = live;
          transfer = { ...transfer, amountStroops: sent.toString() };
        }
      }
    }

    const rejected = await simulate();
    if (rejected) {
      const hint =
        rejected === "AmountTooLow"
          ? `: no unallocated deposit of at least the live quote has reached ${w} yet`
          : rejected === "Unauthorized"
            ? `: the invoice is bound to a different payer`
            : "";
      throw new HttpError(422, `reconcile_direct_muxed_deposit rejected in simulation: ${rejected}${hint}`, rejected);
    }
    const r = await this.relay(this.escrowId(), "reconcile_direct_muxed_deposit", args, signers);
    const after = r.returnValue as InvoiceJson;
    if (!transfer) this.noteTx(id, "funding", r.hash);
    this.stateCache = null;
    return {
      mode: input.mode,
      invoiceId: id,
      muxedAddress: w,
      payer,
      transfer,
      txHash: r.hash,
      tx: txInfo(r),
      fundedStroops: after.funded_amount,
      fundingMethod: after.funding_method,
      lockedRate: after.locked_fx_rate_e7,
    };
  }

  async refund(id: number, execute: boolean) {
    const inv = await this.readInvoice(id);
    let simulated: { ok: boolean; result: string };
    try {
      const r = await this.chain.read<string>(this.escrowId(), "refund_expired", [scv.u64(id)]);
      simulated = { ok: true, result: `refund_expired would return ${r.value} stroops to the payer` };
    } catch (e) {
      simulated = { ok: false, result: `refund_expired rejected: ${contractErrorName(e)}` };
    }
    if (!execute) return { simulated, executed: null };
    if (inv.creator !== this.channel.publicKey()) {
      throw new HttpError(409, "only invoices created through this API can be cancelled by it", "Unauthorized");
    }
    const r = await this.relay(this.escrowId(), "cancel_invoice", [scv.u64(id)]);
    this.stateCache = null;
    return { simulated, executed: { txHash: r.hash, tx: txInfo(r), refundedStroops: String(r.returnValue) } };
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
    } catch {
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

  private async loadStats(): Promise<StatsInfo> {
    const escrow = this.escrowId();
    const [ledger, fx, stats, passkeyAccounts] = await Promise.all([
      this.chain.latestLedger(),
      this.chain.read<FxHealthJson>(this.d.contracts.fxGuard.contractId, "health").then((r) => r.value),
      this.chain.read<EscrowStatsJson>(escrow, "get_stats").then((r) => r.value),
      this.chain.read<number>(this.d.contracts.accountFactory.contractId, "total_accounts").then((r) => Number(r.value)),
    ]);
    const next = Number(stats.next_invoice_id);
    const last = Math.min(next - 1, 1000 + STATS_MAX_INVOICES);
    const ids = Array.from({ length: Math.max(0, last - 1000) }, (_, i) => 1001 + i);
    const invoices = (await Promise.all(ids.map((id) => this.readInvoice(id).catch(() => null)))).filter(
      (x): x is InvoiceView => x !== null,
    );
    const receipts = new Map<string, MilestoneReceiptJson[]>();
    await Promise.all(
      invoices
        .filter((i) => BigInt(i.released_amount) > 0n)
        .map(async (i) => {
          const r = await this.chain.read<MilestoneReceiptJson[]>(escrow, "get_receipts", [scv.u64(Number(i.id))]);
          receipts.set(i.id, r.value);
        }),
    );
    const tax = taxSplitSummary(
      invoices.map((i) => ({ invoice: i, receipts: receipts.get(i.id) ?? [] })),
      { taxVaults: [this.d.accounts.taxVault], studioOps: [this.d.accounts.studioOps] },
    );

    // Escrow-wide invariant per settlement token: the contract's tracked
    // balance equals the sum of what every invoice still holds.
    const xlmSac = this.d.references.nativeXlmSac;
    const tokens = [...new Set([xlmSac, ...invoices.map((i) => i.pay_token)])];
    const escrowBalance = await Promise.all(
      tokens.map(async (token) => {
        const [tracked, balance] = await Promise.all([
          this.chain.read<string>(escrow, "tracked_balance", [scv.address(token)]).then((r) => BigInt(r.value ?? 0)),
          this.chain.tokenBalance(token, escrow).catch(() => null),
        ]);
        const mine = invoices.filter((i) => i.pay_token === token);
        const held = mine.reduce((a, i) => a + BigInt(i.funded_amount) - BigInt(i.released_amount) - BigInt(i.refunded_amount || "0"), 0n);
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

    const reflector = {
      eurc_usd_e7: String(fx.eurc_usd_e7),
      usdc_usd_e7: String(fx.usdc_usd_e7),
      xlm_usd_e7: String(fx.xlm_usd_e7),
      oldest_timestamp: String(fx.oldest_timestamp),
      usdc_depeg_healthy: fx.usdc_depeg_healthy === true,
      stale: fx.stale === true,
    };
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
  async statsCheck(): Promise<HeartbeatRun> {
    const run = await runLiveHeartbeat({
      chain: this.chain,
      deployment: this.d,
      run: this.readLiveRuns().length + this.sessionRuns.length + 1,
      source: "api",
      passkey: this.demo,
    });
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
      }
    };

    await run("reflector", "Reflector EURC / USDC / XLM live prices", async () => {
      const h = (await this.chain.read<FxHealthJson>(this.d.contracts.fxGuard.contractId, "health")).value;
      if (h.stale) throw new Error("oracle prices are stale");
      if (!h.usdc_depeg_healthy) throw new Error("USDC depeg guard tripped");
      const f = (v: string): string => (Number(v) / 1e7).toFixed(4);
      return `EURC $${f(h.eurc_usd_e7)}, USDC $${f(h.usdc_usd_e7)}, XLM $${f(h.xlm_usd_e7)}, peg healthy`;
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
      const phishing = await signWithSoftwarePasskey({ ...pk, rpId: "waybill-login.evil" }, challenge);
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
        await this.chain.read(this.escrowId(), "create_invoice", [
          scv.address(this.channel.publicKey()),
          scv.option(null),
          scv.string("self-test"),
          scv.symbol("EURC"),
          scv.i128(toE7("10")),
          scv.address(this.d.references.nativeXlmSac),
          scv.symbol("XLM"),
          scv.u32(1_001),
          scv.u64(Math.floor(Date.now() / 1000) + 86_400),
          scv.vec([scv.struct({ label: scv.string("All"), bps: scv.u32(10_000) })]),
          scv.vec([scv.struct({ recipient: scv.address(this.d.accounts.taxVault), bps: scv.u32(10_000) })]),
        ]);
      } catch (e) {
        const name = contractErrorName(e);
        if (name === "SlippageExceeded") return "simulated create_invoice with a 1,001 bps guard: rejected with SlippageExceeded (#15)";
        throw new Error(`unexpected error ${name}`);
      }
      throw new Error("over-limit slippage guard was accepted");
    });

    await run("feebump", "Fee-bump sponsor readiness", async () => {
      const res = await fetch(`${this.d.horizonUrl}/accounts/${this.sponsor.publicKey()}`);
      if (!res.ok) throw new Error("sponsor account not found");
      const j = (await res.json()) as { balances: { asset_type: string; balance: string }[] };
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
