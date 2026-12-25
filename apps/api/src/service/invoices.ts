import { DEMO_STUDIO } from "../delivery.js";
import { horizonAccount } from "../horizon.js";
import {
  CURRENCY_SYMBOL,
  signPriceTag,
  type PriceTag,
  StrKey,
  testnetIssuerOf,
  payProblem,
  acceptedSymbols,
  type PaySymbol,
  PaidmarkContractError,
  deriveInvoiceAddress,
  errorMessage,
  hexToBytes,
  scv,
  sigDataFromJson,
  toE7,
  validateBps,
  type EscrowStatsJson,
  type FxQuoteJson,
  type InvokeResult,
  type MilestoneReceiptJson,
  type WebAuthnSigDataJson,
  type xdr,
} from "@paidmark/sdk";
import { deriveCancelCode } from "../guardian.js";
import {
  HttpError,
  dateMoments,
  type CancelResult,
  type RequoteResult,
  type CreateInvoiceInput,
  type InvoiceDetail,
  type MilestoneReviewJson,
  type PrepareCreateInput,
  type PrepareInfo,
  type SellerPrepareInfo,
  type SubmitCreateResult,
  type ClaimHeldShareResult,
  type HeldShareJson,
} from "../types.js";
import { txInfo, contractErrorName } from "./core.js";
import { Passkeys } from "./passkeys.js";

/** Dispute terms of an invoice that sets none: two weeks to agree, then half each. */
const DEFAULT_DECISION_HOURS = 14 * 24;
const DEFAULT_UNDECIDED_BPS = 5_000;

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

/** Writing, reading, requoting and cancelling invoices. */
export abstract class Invoices extends Passkeys {
  demoPriceTag(): Promise<PriceTag> {
    const { contractor } = this.studio;
    return signPriceTag(
      { networkPassphrase: this.chain.networkPassphrase, escrow: this.escrowId(), payTo: contractor.publicKey(), name: "Brand sheet no. 7", currency: "EUR", amount: "2", pay: "USDC", notify: DEMO_STUDIO, until: null },
      contractor,
    );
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
  protected async invoiceArgs(creator: string, input: CreateInvoiceInput): Promise<xdr.ScVal[]> {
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
}
