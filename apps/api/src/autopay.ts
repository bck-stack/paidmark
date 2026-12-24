import { PaidmarkContractError, errorMessage, type PaySymbol, type WebAuthnSigDataJson } from "@paidmark/sdk";
import type { DeliveryStore } from "./delivery.js";
import { HttpError, type FundFromBoxResult } from "./types.js";

/**
 * Payments a client signs before its money is there: "when this much arrives
 * in my account, pay this invoice". The signature covers one token transfer of
 * a fixed amount from the client's account to the invoice's own deposit
 * address, so it can pay this invoice or come back to the client, and nothing
 * else. What the invoice does not need is returned.
 */
export interface AutopayOrder {
  invoiceId: number;
  payer: string;
  /** The token the client signed for; orders from before the choice existed have none. */
  paySymbol?: PaySymbol;
  amountStroops: string;
  /** The signed authorization entry; emptied once the order is finished. */
  entryXdr: string;
  validUntilLedger: number;
  status: "waiting" | "paid" | "failed" | "expired" | "closed";
  transferTxHash: string | null;
  txHash: string | null;
  error: string | null;
}

export type AutopayView = Omit<AutopayOrder, "entryXdr"> & { balanceStroops: string | null };

export interface AutopayDraft {
  paySymbol?: PaySymbol;
  amountStroops: string;
  entryXdr: string;
  payloadHex: string;
  validUntilLedger: number;
}

/** What the live service does for an order. */
export interface AutopayBackend {
  autopayDraft(invoiceId: number, payer: string, payWith?: PaySymbol): Promise<AutopayDraft>;
  autopaySign(draft: AutopayDraft, sig: WebAuthnSigDataJson): Promise<string>;
  /** Balance of the payer in the invoice's token, and whether the order can still pay the invoice. */
  autopayCheck(order: AutopayOrder): Promise<{ balance: bigint; inBox: bigint; ledger: number; payable: boolean }>;
  autopayTransfer(order: AutopayOrder): Promise<string>;
  fundFromBox(id: number, input: { mode: "already-sent"; payer: string }): Promise<FundFromBoxResult>;
}

const DRAFT_TTL_MS = 10 * 60_000;
const PREFIX = "autopay/";

export class Autopay {
  private readonly orders = new Map<string, AutopayOrder>();
  private readonly drafts = new Map<string, { invoiceId: number; payer: string; draft: AutopayDraft; expires: number }>();
  private readonly running = new Map<string, Promise<bigint | null>>();

  constructor(
    private readonly backend: AutopayBackend,
    private readonly store: DeliveryStore,
    private readonly onFunded: (r: FundFromBoxResult) => void = () => undefined,
  ) {}

  private static key(invoiceId: number, payer: string): string {
    return `${invoiceId}|${payer}`;
  }

  /** Open orders of an earlier run of this process. */
  async load(): Promise<number> {
    for (const { value } of await this.store.list(PREFIX)) {
      const o = value as AutopayOrder;
      this.orders.set(Autopay.key(o.invoiceId, o.payer), o);
    }
    return [...this.orders.values()].filter((o) => o.status === "waiting").length;
  }

  async prepare(invoiceId: number, payer: string, payWith?: PaySymbol): Promise<{ requestId: string; challengeHex32: string; amountStroops: string; validUntilLedger: number }> {
    const now = Date.now();
    for (const [k, d] of this.drafts) if (d.expires < now) this.drafts.delete(k);
    const draft = await this.backend.autopayDraft(invoiceId, payer, payWith);
    const requestId = crypto.randomUUID();
    this.drafts.set(requestId, { invoiceId, payer, draft, expires: now + DRAFT_TTL_MS });
    return { requestId, challengeHex32: draft.payloadHex, amountStroops: draft.amountStroops, validUntilLedger: draft.validUntilLedger };
  }

  async submit(invoiceId: number, requestId: string, sig: WebAuthnSigDataJson): Promise<AutopayView> {
    const d = this.drafts.get(requestId);
    if (!d || d.expires < Date.now() || d.invoiceId !== invoiceId) throw new HttpError(404, "unknown or expired request id", "RequestExpired");
    this.drafts.delete(requestId);
    const order: AutopayOrder = {
      invoiceId,
      payer: d.payer,
      paySymbol: d.draft.paySymbol,
      amountStroops: d.draft.amountStroops,
      entryXdr: await this.backend.autopaySign(d.draft, sig),
      validUntilLedger: d.draft.validUntilLedger,
      status: "waiting",
      transferTxHash: null,
      txHash: null,
      error: null,
    };
    await this.save(order);
    return this.status(invoiceId, d.payer) as Promise<AutopayView>;
  }

  /** The order of `payer`, after trying to pay once; null without one. */
  async status(invoiceId: number, payer: string): Promise<AutopayView | null> {
    const key = Autopay.key(invoiceId, payer);
    if (!this.orders.has(key)) return null;
    const balance = await this.attempt(key);
    const { entryXdr: _signed, ...view } = this.orders.get(key)!;
    return { ...view, balanceStroops: balance?.toString() ?? null };
  }

  /** Tries every open order, so a client can close the page. */
  async sweep(): Promise<void> {
    for (const [key, o] of this.orders) if (o.status === "waiting") await this.attempt(key);
  }

  private async save(order: AutopayOrder): Promise<void> {
    this.orders.set(Autopay.key(order.invoiceId, order.payer), order);
    await this.store.put(`${PREFIX}${order.invoiceId}/${order.payer}`, order);
  }

  /** One try at a time per order: a second caller gets the first one's answer. */
  private attempt(key: string): Promise<bigint | null> {
    const running = this.running.get(key);
    if (running) return running;
    const job = this.tryPay(this.orders.get(key)!).finally(() => this.running.delete(key));
    this.running.set(key, job);
    return job;
  }

  private async tryPay(order: AutopayOrder): Promise<bigint | null> {
    if (order.status !== "waiting") return null;
    const finish = (change: Partial<AutopayOrder>) => this.save({ ...order, ...change, entryXdr: "" });
    let balance: bigint | null = null;
    try {
      const now = await this.backend.autopayCheck(order);
      balance = now.balance;
      const amount = BigInt(order.amountStroops);
      const sent = order.transferTxHash !== null || now.inBox >= amount;
      if (!now.payable) {
        await finish({ status: "closed", error: "the invoice was paid or closed another way" });
      } else if (!sent && now.ledger > order.validUntilLedger) {
        await finish({ status: "expired", error: "the money did not arrive in time" });
      } else if (sent || balance >= amount) {
        if (!sent) {
          order = { ...order, transferTxHash: await this.backend.autopayTransfer(order) };
          await this.save(order);
        }
        const r = await this.backend.fundFromBox(order.invoiceId, { mode: "already-sent", payer: order.payer });
        await finish({ status: "paid", txHash: r.txHash });
        this.onFunded(r);
      }
    } catch (e) {
      // A refusal by the contracts is final; anything else (a busy RPC node) is tried again.
      if (e instanceof PaidmarkContractError || (e instanceof HttpError && e.status < 500)) await finish({ status: "failed", error: errorMessage(e) });
      console.warn(`[api] automatic payment of invoice #${order.invoiceId} did not go through: ${errorMessage(e)}`);
    }
    return balance;
  }
}
