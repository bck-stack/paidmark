import { existsSync, readFileSync } from "node:fs";
import { horizonAccount } from "../horizon.js";
import { readInvoiceEvents } from "../ledger-events.js";
import {
  readInvoices,
  STATS_VERSION,
  auditEscrow,
  type AuditReport,
  CCTP_STELLAR_TESTNET,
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
  Operation,
  TESTNET,
  TransactionBuilder,
  buildWebAuthnSigScVal,
  createSoftwarePasskey,
  decodeMuxedContractLocal,
  rpIdHash,
  deriveInvoiceAddress,
  errorMessage,
  parseInvoiceAddress,
  scv,
  signWithSoftwarePasskey,
  type EscrowStatsJson,
  type FxHealthJson,
  type MilestoneReceiptJson,
  type xdr,
} from "@paidmark/sdk";
import { IncomeDesk } from "../income.js";
import {
  HttpError,
  type CreateInvoiceInput,
  type HealthInfo,
  type BookEntry,
  type InvoiceView,
  type ReceiptInfo,
  type SelfTestCheck,
  type SelfTestResult,
  type StateInfo,
  type StatsInfo,
  type StatsSnapshot,
} from "../types.js";
import { DEMO_RP_ID, txInfo, contractErrorName, type LiveServiceOptions } from "./core.js";
import { Rails } from "./rails.js";

const STATE_CACHE_MS = 4_000;
const STATS_CACHE_MS = 15_000;
/** Every invoice id the escrow has given out so far. */
/** How often the books are read again before a difference between them counts as one. */
const BOOK_LOOKS = 4;

const upTo = (nextInvoiceId: string | number): number[] => Array.from({ length: Math.max(0, Number(nextInvoiceId) - 1001) }, (_, i) => 1001 + i);
/** Heartbeat runs triggered through `POST /api/stats/check`, kept in memory only. */
const MAX_SESSION_RUNS = 50;
/** About 7 days of 5-second ledgers. */
const TTL_WARN_LEDGERS = 120_960;
const MIN_SPONSOR_XLM = 50;

/** What the service says about itself and the ledger: state, books, receipts, statistics, audit. */
export abstract class Reports extends Rails {
  private incomeDesk: IncomeDesk | null = null;
  private readonly liveRunsPath: string | null;
  private readonly sessionRuns: HeartbeatRun[] = [];
  private statsCache: { at: number; value: Promise<StatsInfo> } | null = null;

  constructor(opts: LiveServiceOptions) {
    super(opts);
    this.liveRunsPath = opts.liveRunsPath ?? null;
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

  /** Every invoice, and next to it what the contract itself says it keeps, per settlement token. */
  private async tally() {
    const escrow = this.escrowId();
    const stats = await this.chain.read<EscrowStatsJson>(escrow, "get_stats").then((r) => r.value);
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
    return { stats, invoices, tax, escrowBalance, stranded };
  }

  private async loadStats(): Promise<StatsInfo> {
    const escrow = this.escrowId();
    const [ledger, fx, first, passkeyAccounts] = await Promise.all([
      this.chain.latestLedger(),
      this.chain.read<FxHealthJson>(this.d.contracts.fxGuard.contractId, "health").then((r) => r.value),
      this.tally(),
      this.chain.read<number>(this.d.contracts.accountFactory.contractId, "total_accounts").then((r) => Number(r.value)),
    ]);
    let tally = first;
    // Invoices and balances are two reads. A payment between them looks like money that belongs to
    // nobody, and is gone in the next look. Money that is missing stays, and is shown.
    for (let looks = 1; looks < BOOK_LOOKS && tally.stranded !== 0n; looks++) tally = await this.tally();
    const { stats, invoices, tax, escrowBalance, stranded } = tally;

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
      prices: fx,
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
