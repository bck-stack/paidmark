import type { AutopayDraft, AutopayOrder } from "../autopay.js";
import { createHash } from "node:crypto";
import {
  Operation,
  StrKey,
  paidIn,
  acceptedSymbols,
  coversInvoice,
  type PaySymbol,
  withNewEnvelope,
  bytesToHex,
  deriveDepositBoxAddress,
  deriveInvoiceAddress,
  errorMessage,
  fromE7,
  hexToBytes,
  scv,
  sigDataFromJson,
  toE7,
  type FxQuoteJson,
  type InvoiceJson,
  type InvokeResult,
  type AuthSigner,
  type WebAuthnSigDataJson,
  type xdr,
} from "@paidmark/sdk";
import { assertDemoFundingCap, withinDemoFundingCap } from "../demo-limits.js";
import { listInvoiceTransfers, owedToPayer, type InvoiceTransfer } from "../transfers.js";
import {
  HttpError,
  type DepositBoxInfo,
  type DepositBoxToken,
  type FundFromBoxInput,
  type FundFromBoxResult,
  type RefundBoxResult,
  type RefundUnallocatedInput,
  type RefundUnallocatedResult,
  type PrepareInfo,
  type ReconcileInput,
  type ReconcileResult,
} from "../types.js";
import { classicAsset, txInfo, contractErrorName } from "./core.js";
import { Invoices } from "./invoices.js";

/** How long a payment signed before the money is there stays valid: one day. */
const AUTOPAY_LEDGERS = 17_280;
/** Restocked in the background when it holds less than this (7 USDC, more than one 5 EUR demo invoice). */
const DEMO_PAYER_USDC_LOW_STROOPS = 70_000_000n;
/** What the demo wallet sends on top when it is asked to pay too much (0.50). */
const DEMO_EXCESS_STROOPS = 5_000_000n;
/** Domain of the single-use reference for refunding the excess of a reconciled overpayment. */
export const EXCESS_REF_DOMAIN = "paidmark-unallocated-excess-v1";

/** `sha256("paidmark-unallocated-excess-v1|" || tx hash)`, hex: the excess refund reference of a reconciled transfer. */
export function excessRefFor(txHash: string): string {
  return createHash("sha256").update(`${EXCESS_REF_DOMAIN}|${txHash.toLowerCase()}`).digest("hex");
}

/** How long after it was last shown a deposit box is checked for money. */
const BOX_WATCH_MS = 60 * 60_000;
const BOX_WATCH_MAX = 100;

const tokenOfBox = (box: Pick<DepositBoxInfo, "tokens"> & DepositBoxToken, symbol: string): DepositBoxToken => box.tokens.find((t) => t.paySymbol === symbol) ?? box;

/** Every way money reaches an invoice, and the way back for what was sent wrong. */
export abstract class Payments extends Invoices {
  /** Deposit boxes shown to a payer lately, checked by `sweepDepositBoxes`. */
  private readonly watchedBoxes = new Map<string, { id: number; payer: string; until: number }>();
  private readonly boxFunding = new Map<string, Promise<FundFromBoxResult>>();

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
      return this.spendShared(demo.account, inv.pay_token, amount, async (due) => {
        const topUp = await (inv.pay_symbol === "XLM" ? this.ensureDemoPayerXlm(demo.account, due) : this.ensureSettlementFunds(demo.account, inv, due));
        topUpTxHash = topUp ?? topUpTxHash;
        return this.relay(
          this.escrowId(),
          "deposit_for_invoice",
          [scv.address(demo.account), scv.address(w), scv.i128(amount), scv.symbol(inv.pay_symbol)],
          { [demo.account]: this.passkeySigner(demo.passkey) },
        );
      });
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
      const t = await this.spendShared(payer, inv.pay_token, amount, async (due) => {
        const held = await this.xlmBalance(payer);
        const needXlm = (inv.pay_symbol === "XLM" ? due() : 0n) + toE7("5");
        if (held < needXlm) await this.topUp(payer, needXlm + toE7("5") - held);
        if (inv.pay_symbol !== "XLM") {
          if ((await this.creditLine(payer, inv.pay_symbol)) === null) {
            const hash = await this.submitClassic(ext, (b) => b.addOperation(Operation.changeTrust({ asset: classicAsset(inv.pay_symbol) })));
            this.log(`external wallet opened a Testnet ${inv.pay_symbol} trustline (${hash})`);
          }
          await this.ensureSettlementFunds(payer, inv, due);
        }
        return this.externalLock.run(() => withNewEnvelope(() => this.chain.transfer(inv.pay_token, ext, box.address, amount)));
      });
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
   * `to_muxed_id == invoice id`, adding up to what the contract would lock.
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

    // The arbiter's duty before signing: the payer must really have sent what
    // the contract would lock to this invoice's W... address, in transfers
    // that were not returned or matched before.
    const live = BigInt((await this.liveQuote(id, inv.pay_symbol)).pay_amount_stroops);
    let sent: InvoiceTransfer[];
    try {
      sent = await listInvoiceTransfers(this.chain, {
        token: inv.pay_token,
        from: payer,
        escrow: this.escrowId(),
        invoiceId: id,
        startLedger: inv.created_ledger,
      });
    } catch (e) {
      throw new HttpError(502, `could not read transfer events to verify the payer: ${errorMessage(e)}`, "UpstreamError");
    }
    const used = await Promise.all(
      sent.map(async (t) => (await this.chain.read<string | number | null>(this.escrowId(), "get_reconciled_tx", [scv.bytes(hexToBytes(t.txHash))])).value != null),
    );
    const fresh = sent.filter((_, i) => !used[i]);
    if (sent.length > 0 && fresh.length === 0) {
      throw new HttpError(409, `every transfer from ${payer} to ${w} was already reconciled`, "TxAlreadyReconciled");
    }
    const total = fresh.reduce((a, t) => a + t.amountStroops, 0n);
    const args = [scv.u64(id), scv.address(payer), scv.symbol(inv.pay_symbol), scv.bytes(hexToBytes(fresh[0]?.txHash ?? "00".repeat(32)))];
    // The contract takes a deposit that the rate left a little short, but it sees only the pool of all deposits.
    const lock = await this.directLock(args).catch((e: unknown) => contractErrorName(e));
    if (total === 0n || (total < live ? typeof lock === "string" || lock > total : typeof lock !== "string" && lock > total)) {
      throw new HttpError(
        403,
        `no transfers from ${payer} to ${w} covering the live quote were found (${total} of ${live} stroops); the arbiter only reconciles a deposit whose transfer event names this invoice`,
        "PayerNotVerified",
      );
    }
    const txRef = fresh[0]!.txHash;
    if (typeof lock === "string") {
      const hint =
        lock === "AmountTooLow"
          ? `: no unallocated deposit of at least the live quote has reached ${w} yet`
          : lock === "Unauthorized"
            ? `: the invoice is bound to a different payer`
            : "";
      throw new HttpError(422, `reconcile_direct_muxed_deposit rejected in simulation: ${lock}${hint}`, lock);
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

  /** What `reconcile_direct_muxed_deposit` would take out of the pool, an early payment discount included. */
  private async directLock(args: xdr.ScVal[]): Promise<bigint> {
    const after = (await this.chain.read<InvoiceJson>(this.escrowId(), "reconcile_direct_muxed_deposit", args)).value;
    return BigInt(after.funded_amount) + BigInt(after.discount_amount);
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
      const unused = rows.filter((r) => r.reg === null).reduce((a, r) => a + r.amountStroops, 0n);
      const canFund = await this.directLock([scv.u64(id), scv.address(payer), scv.symbol(inv.pay_symbol), scv.bytes(hexToBytes(pick.ref))]).then(
        (lock) => lock <= unused,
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
}
