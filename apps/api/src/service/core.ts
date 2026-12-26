import { createHash, randomUUID } from "node:crypto";
import { horizonAccount } from "../horizon.js";
import {
  Asset,
  CURRENCY_SYMBOL,
  Keypair,
  StrKey,
  TESTNET,
  testnetIssuerOf,
  payProblem,
  paidIn,
  acceptedSymbols,
  type PaySymbol,
  TransactionBuilder,
  PaidmarkContractError,
  PaidmarkStellar,
  sendAndConfirm,
  withNewEnvelope,
  bytesToHex,
  deriveInvoiceAddress,
  errorMessage,
  friendbotFund,
  normalizeDomain,
  scv,
  signWithSoftwarePasskey,
  toE7,
  type Deployment,
  type ExternalSignature,
  type FxQuoteJson,
  type InvoiceJson,
  type InvokeResult,
  type AuthSigner,
  type PasskeyAuthSigner,
  type PendingInvocation,
  type SoftwarePasskey,
  type xdr,
} from "@paidmark/sdk";
import { verifyCancelCode } from "../guardian.js";
import { DemoWork } from "../demo-work.js";
import { Lanes } from "../lanes.js";
import { limitedFetch, type FetchLike } from "../anchor.js";
import { HttpError, type RoleKeys, type DemoStudioAccounts, type InvoiceView, type MilestoneAction, type PrepareInfo, type StateInfo, type TxInfo } from "../types.js";

export const PENDING_TTL_MS = 5 * 60_000;
export const PASSKEY_FUND_XLM = "300";
/** RP ID of server-held software passkeys; their accounts pin SHA-256 of it. */
export const DEMO_RP_ID = "paidmark.local";

export interface InvoiceTxs {
  funding: string | null;
  releases: Record<string, string>;
}

export type Log = (msg: string) => void;

export interface Pending {
  action: "fund" | "release" | MilestoneAction | "create" | "cancel" | "requote" | "cashout" | "income" | "cancel-recovery" | "cctp-return";
  invoiceId: number;
  /** Address whose passkey must sign the payload. */
  signer: string;
  invocation: PendingInvocation;
  milestoneIndex?: number;
  expires: number;
}

/** How many transactions of different invoices can be on their way at the same time. */
export const LANES = 4;

/** Serializes submissions so an account never races its own sequence number. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/** Circle's Testnet USDC or EURC as a classic asset. */
export const classicAsset = (code: string): Asset => new Asset(code, testnetIssuerOf(code));

export function txInfo(r: InvokeResult): TxInfo {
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

export function contractErrorName(e: unknown): string {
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

/** What every part of the live service stands on: the keys, the queue of transactions, the relayer, and reads of one invoice. */
export abstract class ServiceCore {
  readonly d: Deployment;
  readonly chain: PaidmarkStellar;
  protected sponsor: Keypair;
  protected channel: Keypair;
  protected readonly arbiter: Keypair;
  protected readonly guardian: Keypair;
  protected readonly ephemeral: { sponsor: boolean; channel: boolean; arbiter: boolean; guardian: boolean };
  protected readonly fetchImpl: FetchLike;
  protected demo: { account: string; passkey: SoftwarePasskey } | null = null;
  protected demoInit: Promise<void> | null = null;
  protected readonly demoEnv: { account?: string; passkeyB64?: string };
  protected readonly external: Keypair;
  /** The demo studio, recipient of invoices created without splits. Derived, so a restart finds the same accounts. */
  protected readonly studio: { contractor: Keypair; taxVault: Keypair; studioOps: Keypair };
  protected studioReady: Promise<void> | null = null;
  private readonly externalEphemeral: boolean;
  private externalReady: Promise<void> | null = null;
  /** Transactions with the relayer channel as their source: the ones it authorizes itself, and those that take the next number of a contract. */
  private readonly lock = new Mutex();
  /** Every other transaction, several at a time. */
  private readonly lanes = new Lanes((job) => this.inOrder(job));
  /** Transfers of the demo's external wallet. */
  protected readonly externalLock = new Mutex();
  /** Deliveries of the demo studio: its contractor is their source, so they never hold up a payment. */
  protected readonly studioLock = new Mutex();
  protected readonly pending = new Map<string, Pending>();
  protected stateCache: { at: number; value: Promise<StateInfo> } | null = null;
  protected readonly log: Log;
  /** Background work that failed. No answer carries it, so it goes to `console.warn`, which is reported. */
  protected readonly warn: Log;
  /** Funding and release tx hashes per invoice, seeded from recorded proofs. */
  protected readonly txLog = new Map<number, InvoiceTxs>();
  protected sponsorRefill: Promise<void> | null = null;

  constructor(opts: LiveServiceOptions) {
    this.d = opts.deployment;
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

  protected noteTx(invoiceId: number, kind: "funding" | "release", hash: string, milestone?: number): void {
    const entry = this.txLog.get(invoiceId) ?? { funding: null, releases: {} };
    if (kind === "funding") entry.funding ??= hash;
    else if (milestone !== undefined) entry.releases[String(milestone)] = hash;
    this.txLog.set(invoiceId, entry);
  }

  /** Opens the sending accounts one by one; payments start before the last one is there. Derived, so a restart finds the same ones. */
  protected async openLanes(): Promise<void> {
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

  studioAccounts(): DemoStudioAccounts {
    return { contractor: this.studio.contractor.publicKey(), taxVault: this.studio.taxVault.publicKey(), studioOps: this.studio.studioOps.publicKey() };
  }

  protected async accountExists(pub: string): Promise<boolean> {
    return (await horizonAccount(this.d.horizonUrl, pub)) !== null;
  }

  protected passkeySigner(p: SoftwarePasskey): PasskeyAuthSigner {
    return { kind: "passkey", sign: (payload) => signWithSoftwarePasskey(p, payload) };
  }

  /** Funds the external wallet on first use (Friendbot), so startup stays fast. */
  protected async ensureExternalWallet(): Promise<Keypair> {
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
    return this.lock.run(() => withNewEnvelope(() => job(this.channel)));
  }

  /** Beside other transactions, but after the earlier ones of `key`. */
  protected beside<T>(key: string, job: (source: Keypair) => Promise<T>): Promise<T> {
    return this.lanes.run(key, (source) => withNewEnvelope(() => job(source)));
  }

  /** Sponsor fee-bumped invocation. `ordered` ones come from the relayer channel. */
  protected relay(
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
  protected complete(p: Pending, sig: ExternalSignature): Promise<InvokeResult> {
    const send = (source: Keypair) => this.chain.completeInvoke(p.invocation, sig, source);
    // A new invoice takes the next id, and a counted income the next leaf of the tree.
    if (p.action === "create" || p.action === "income") return this.inOrder(send);
    return this.beside(p.invoiceId > 0 ? scv.u64(p.invoiceId).toXdr("base64") : p.signer, send);
  }

  escrowId(): string {
    return this.d.contracts.escrow.contractId;
  }

  protected async readInvoice(id: number): Promise<InvoiceView> {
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

  protected async liveQuote(id: number, pay: string): Promise<FxQuoteJson> {
    return (await this.chain.read<FxQuoteJson>(this.escrowId(), "quote_invoice", [scv.u64(id), scv.symbol(pay)])).value;
  }

  /** Invoice and live quote in the token the client chose; the first token of the invoice without a choice. */
  protected async forPayment(id: number, pay?: PaySymbol): Promise<{ inv: InvoiceView; quoted: Promise<FxQuoteJson> }> {
    const early = pay ? this.liveQuote(id, pay) : null;
    early?.catch(() => undefined);
    const inv = this.inPayToken(await this.readInvoice(id), pay);
    const quoted = early ?? this.liveQuote(id, inv.pay_symbol);
    quoted.catch(() => undefined);
    return { inv, quoted };
  }

  protected inPayToken(inv: InvoiceView, pay?: string): InvoiceView {
    const view = pay ? paidIn(inv, pay) : inv;
    if (!view) throw new HttpError(400, `invoice ${inv.id} accepts ${acceptedSymbols(inv).join(" and ")}, not ${pay}`, "PayTokenNotAccepted");
    return view;
  }

  protected async xlmBalance(holder: string): Promise<bigint> {
    return this.chain.tokenBalance(TESTNET.nativeSac, holder);
  }

  protected async isPasskeyAccount(address: string): Promise<boolean> {
    if (!StrKey.isValidContract(address)) return false;
    try {
      await this.chain.read(address, "get_signer");
      return true;
    } catch {
      return false;
    }
  }

  /** Accounts that can answer a `prepare` step: passkey accounts, and classic accounts through their wallet. */
  protected async canSign(address: string): Promise<boolean> {
    return StrKey.isValidEd25519PublicKey(address) || this.isPasskeyAccount(address);
  }

  protected payTokenFor(pay: PaySymbol): string {
    return { XLM: this.d.references.nativeXlmSac, USDC: this.d.references.usdcSac, EURC: this.d.references.eurcSac ?? TESTNET.eurcSac }[pay];
  }

  /**
   * Signs and submits classic operations of `account`, in line with its other ones.
   * Sent like every contract call: the same envelope again after a dropped connection. Horizon's own
   * submission answers 504 after 30 seconds and may never have passed the transaction on.
   *
   * The sponsor only signs its operations and a sending account carries them. While a contract call
   * whose fee an account pays is on its way, nodes drop a classic transaction of that same account.
   */
  protected async submitClassic(account: Keypair, build: (b: TransactionBuilder) => TransactionBuilder, coSigners: Keypair[] = []): Promise<string> {
    const send = async (source: Keypair) => {
      const acct = await this.chain.server.getAccount(source.publicKey());
      const tx = build(new TransactionBuilder(acct, { fee: "10000", networkPassphrase: this.d.networkPassphrase })).setTimeout(60).build();
      // The network refuses a signature that no operation asks for, and a sending account may carry the operations of others only.
      const acting = new Set([source.publicKey(), ...tx.operations.map((o) => o.source ?? source.publicKey())]);
      tx.sign(...[...new Set([source, account, ...coSigners])].filter((k) => acting.has(k.publicKey())));
      return sendAndConfirm(this.chain.server, tx);
    };
    return account === this.sponsor ? this.beside(account.publicKey(), send) : this.externalLock.run(() => withNewEnvelope(() => send(account)));
  }

  protected purgePending(): void {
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

  /**
   * Takes a pending seller action out of the map. A request id prepared for
   * another action or invoice is refused (409) and stays usable.
   */
  protected takePending(prepareId: string, action: "create" | "cancel" | "requote" | "cashout" | "cctp-return", invoiceId?: number): Pending {
    this.purgePending();
    const p = this.pending.get(prepareId);
    if (!p) throw new HttpError(404, "unknown or expired prepare id", "RequestExpired");
    if (p.action !== action || (invoiceId !== undefined && p.invoiceId !== invoiceId)) {
      throw new HttpError(409, `prepare id ${prepareId} was issued for ${p.action} of invoice ${p.invoiceId || "(new)"}, not ${action}${invoiceId !== undefined ? ` of invoice ${invoiceId}` : ""}`, "PrepareMismatch");
    }
    this.pending.delete(prepareId);
    return p;
  }

  /** A call of the escrow that needs no signature: simulated first, so a refusal costs nothing and names its reason. */
  protected async callEscrow(method: string, args: xdr.ScVal[]): Promise<InvokeResult> {
    try {
      await this.chain.read(this.escrowId(), method, args);
    } catch (e) {
      const name = contractErrorName(e);
      throw new HttpError(422, `${method} rejected in simulation: ${name}`, name);
    }
    return this.relay(this.escrowId(), method, args);
  }

  protected async prepare(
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

  /** 409 `ArbiterNotManaged` unless this API's arbiter key is the deployed escrow arbiter. */
  protected async requireManagedArbiter(what: string, method: string): Promise<void> {
    const cfg = (await this.chain.read<{ arbiter?: string } | null>(this.escrowId(), "get_config")).value;
    if (cfg?.arbiter !== this.arbiter.publicKey()) {
      throw new HttpError(
        409,
        `the escrow arbiter is ${cfg?.arbiter ?? "not configured"}, not this API's arbiter key, so this API cannot ${what}; the arbiter must sign ${method}`,
        "ArbiterNotManaged",
      );
    }
  }

  /** 403 `InvalidCancelCode` unless `cancelCode` is this invoice's HMAC cancel code. */
  protected requireCancelCode(id: number, cancelCode: string | undefined): void {
    if (!verifyCancelCode(this.channel.rawSecretKey(), id, cancelCode)) {
      throw new HttpError(403, `cancel code missing or invalid for invoice ${id}`, "InvalidCancelCode");
    }
  }
}
