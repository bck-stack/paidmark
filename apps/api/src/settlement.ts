import { errorMessage, hexToBytes, scv, type BadPiece, type InvokeResult, type MilestoneReceiptJson, type xdr } from "@paidmark/sdk";
import type { DeliveryStore } from "./delivery.js";
import { keepingKey } from "./parcels.js";
import { HttpError, type MilestoneReviewJson } from "./types.js";

/**
 * The way of a locked file after its approval, in calls nobody has to sign:
 *
 *   approved, the money is set aside  ->  `open_delivery` puts the key on the ledger
 *   opened                            ->  `settle_delivery` with the client's secret, or after an hour without it
 *                                     ->  or `prove_bad_piece`, and the money goes back
 *   no key within three days          ->  `reclaim_unopened`, and the money goes back
 *
 * Every step is open to anyone, so this server is only the first to send it.
 * What it has started it follows until the end, also after a restart.
 */

/** The client's device sends its own proof first; this server's comes after this long. */
const OWN_CHECK_AFTER_SECS = 5 * 60;
/** The ledger's clock and this one may differ a little. */
const CLOCK_ROOM_SECS = 10;

export interface FileDesk {
  /** Whether the delivered file is here. */
  has(id: number, idx: number, review: MilestoneReviewJson): Promise<boolean>;
  /** Null while only the studio has the key. */
  keyFor(id: number, idx: number, review: MilestoneReviewJson | undefined): Promise<string | null>;
  badPiece(id: number, idx: number, review: MilestoneReviewJson): Promise<BadPiece | null>;
}

export interface SettlementDeps {
  /** Simulates one of the escrow's calls and then sends it; a refusal is an `HttpError` with the contract's error name as its code. */
  call(method: string, args: xdr.ScVal[]): Promise<InvokeResult>;
  reviewOf(id: number): Promise<MilestoneReviewJson[] | null>;
  /** Existing payout receipt for a milestone already released on the ledger (used to make repeated `settle` calls idempotent across restarts). */
  receiptOf?(id: number, idx: number): Promise<{ txHash: string | null; receipt: MilestoneReceiptJson } | null>;
  /** Told about every payout. */
  note(id: number, idx: number, result: InvokeResult): void;
  /** Told about what the sweep did, since no request waits for it. */
  onSwept(kind: "paid" | "returned", id: number, idx: number, txHash: string): void;
  onChange(): void;
  log(message: string): void;
  warn(message: string): void;
  now?: () => number;
}

const pair = (id: number, idx: number): xdr.ScVal[] => [scv.u64(id), scv.u32(idx)];
const isAwarded = (r: MilestoneReviewJson | undefined): r is MilestoneReviewJson => !!r && !r.released && r.awarded_at !== "0";

export class Settlement {
  files: FileDesk | null = null;
  private store: DeliveryStore | null = null;
  private readonly watched = new Map<string, { id: number; idx: number; sound: boolean }>();
  private readonly running = new Map<string, Promise<unknown>>();
  private readonly settled = new Map<string, { result: InvokeResult; receipt: MilestoneReceiptJson }>();

  constructor(private readonly d: SettlementDeps) {}

  private secs(): number {
    return Math.floor((this.d.now?.() ?? Date.now()) / 1000);
  }

  async load(store: DeliveryStore): Promise<void> {
    this.store = store;
    for (const { key, value } of await store.list("award:")) {
      if (value) this.watched.set(key.slice("award:".length), { ...(value as { id: number; idx: number }), sound: false });
    }
  }

  private async watch(id: number, idx: number): Promise<void> {
    const key = `${id}/${idx}`;
    if (this.watched.has(key)) return;
    this.watched.set(key, { id, idx, sound: false });
    await this.store?.put(`award:${key}`, { id, idx });
  }

  private async unwatch(key: string): Promise<void> {
    if (this.watched.delete(key)) await this.store?.put(`award:${key}`, null);
  }

  /** One step at a time for each milestone. */
  private inTurn<T>(id: number, idx: number, job: () => Promise<T>): Promise<T> {
    const key = `${id}/${idx}`;
    const p = (this.running.get(key) ?? Promise.resolve()).catch(() => undefined).then(job);
    this.running.set(key, p);
    void p.catch(() => undefined).finally(() => this.running.get(key) === p && this.running.delete(key));
    return p;
  }

  private async review(id: number, idx: number): Promise<MilestoneReviewJson> {
    const r = (await this.d.reviewOf(id))?.[idx];
    if (!r) throw new HttpError(502, "the ledger gave no answer about this milestone, try again", "NoReview");
    return r;
  }

  /** After any decision about a milestone: when it set money aside for a locked file, opens the file and stays with it. */
  follow(id: number, idx: number): Promise<void> {
    return this.inTurn(id, idx, async () => {
      const r = await this.review(id, idx);
      if (!isAwarded(r)) return;
      await this.watch(id, idx);
      await this.openIfHere(id, idx, r);
    }).catch((e: unknown) => this.d.warn(`invoice #${id}: the approved file could not be opened yet, the next try follows: ${errorMessage(e)}`));
  }

  private async openIfHere(id: number, idx: number, r: MilestoneReviewJson): Promise<InvokeResult | null> {
    if (r.opened_at !== "0") return null;
    const key = (await this.files?.keyFor(id, idx, r)) ?? null;
    if (!key) return null;
    const done = await keepingKey(key, () => this.d.call("open_delivery", [...pair(id, idx), scv.bytes(hexToBytes(key))]));
    this.d.log(`invoice #${id}: the key of milestone ${idx + 1} is on the ledger (${done.hash})`);
    this.d.onChange();
    return done;
  }

  /** The studio's claim of a locked file whose review time is over: the key goes on the ledger, the payout follows an hour later. */
  claim(id: number, idx: number): Promise<InvokeResult> {
    return this.inTurn(id, idx, async () => {
      const done = await this.openIfHere(id, idx, await this.review(id, idx));
      if (!done) throw new HttpError(409, "the file is open already, or its key is not here", "FileKeyNeeded");
      await this.watch(id, idx);
      return done;
    });
  }

  /** Pays for an opened file: with the secret of the client's device at once, without it after the check time. */
  settle(id: number, idx: number, secretHex: string | null): Promise<{ result: InvokeResult; receipt: MilestoneReceiptJson; alreadySettled?: boolean }> {
    return this.inTurn(id, idx, async () => {
      const key = `${id}/${idx}`;
      const r = await this.review(id, idx);
      if (r.released) {
        const cached = this.settled.get(key);
        if (cached) return { ...cached, alreadySettled: true };
        if (r.file_key && this.d.receiptOf) {
          const existing = await this.d.receiptOf(id, idx);
          if (existing) {
            const result = {
              hash: existing.txHash ?? "",
              ledger: Number(existing.receipt.released_ledger),
              cpuInstructions: 0,
              feeStroops: "0",
              returnValue: existing.receipt,
            } as unknown as InvokeResult;
            return { result, receipt: existing.receipt, alreadySettled: true };
          }
        }
        throw new HttpError(409, "this milestone is paid already", "MilestoneAlreadyReleased");
      }
      if (isAwarded(r) && r.opened_at === "0" && !(await this.openIfHere(id, idx, r))) throw new HttpError(409, "the key of this file is not on the ledger yet", "FileKeyNeeded");
      const result = await this.d.call("settle_delivery", [...pair(id, idx), scv.option(secretHex ? scv.bytes(hexToBytes(secretHex)) : null)]);
      const receipt = result.returnValue as MilestoneReceiptJson;
      this.settled.set(key, { result, receipt });
      if (this.settled.size > 500) this.settled.delete(this.settled.keys().next().value!);
      this.d.log(`invoice #${id}: milestone ${idx + 1} is checked and paid (${result.hash})`);
      this.d.note(id, idx, result);
      this.d.onChange();
      await this.unwatch(key);
      return { result, receipt };
    });
  }

  /** Sends the proof that one piece of the opened file is not what the studio promised. */
  refute(id: number, idx: number, bad: BadPiece): Promise<{ result: InvokeResult; returnedStroops: string }> {
    return this.inTurn(id, idx, async () => {
      const r = await this.review(id, idx);
      if (isAwarded(r) && r.opened_at === "0" && !(await this.openIfHere(id, idx, r))) throw new HttpError(409, "the key of this file is not on the ledger yet", "FileKeyNeeded");
      const args = [...pair(id, idx), scv.u32(bad.piece), scv.bytes(bad.sealed), scv.bytes(bad.plainHash), scv.vec(bad.path.map((h) => scv.bytes(h)))];
      const result = await this.d.call("prove_bad_piece", args);
      this.d.log(`invoice #${id}: piece ${bad.piece + 1} of the opened file is not what was promised, the money went back (${result.hash})`);
      this.d.onChange();
      await this.unwatch(`${id}/${idx}`);
      return { result, returnedStroops: String(result.returnValue) };
    });
  }

  /** The demo payer lives on this server, so the check of its file does too: the first bad piece, or null. */
  async inspect(id: number, idx: number): Promise<BadPiece | null> {
    return (await this.files?.badPiece(id, idx, await this.review(id, idx))) ?? null;
  }

  /** Takes every watched milestone one step further, when its time has come. */
  async sweep(): Promise<void> {
    for (const [key, w] of [...this.watched]) {
      const { id, idx } = w;
      try {
        const r = (await this.d.reviewOf(id))?.[idx];
        if (!r) continue;
        if (!isAwarded(r)) {
          await this.unwatch(key);
          continue;
        }
        const late = this.secs() > Number(r.award_ends_at) + CLOCK_ROOM_SECS;
        if (r.opened_at === "0") {
          // The visitor's own request may have been ahead in line and finished this step.
          const done = await this.inTurn(id, idx, async () => {
            const now = await this.review(id, idx);
            return !isAwarded(now) || now.opened_at !== "0" || !!(await this.openIfHere(id, idx, now));
          });
          if (done) continue;
          if (!late) continue;
          const back = await this.inTurn(id, idx, () => this.d.call("reclaim_unopened", pair(id, idx)));
          this.d.log(`invoice #${id}: no key came for milestone ${idx + 1}, the money went back (${back.hash})`);
          this.d.onChange();
          this.d.onSwept("returned", id, idx, back.hash);
          await this.unwatch(key);
          continue;
        }
        if (!w.sound && this.secs() - Number(r.opened_at) > OWN_CHECK_AFTER_SECS) {
          const bad = (await this.files?.badPiece(id, idx, r)) ?? null;
          if (bad) {
            this.d.onSwept("returned", id, idx, (await this.refute(id, idx, bad)).result.hash);
            continue;
          }
          w.sound = true;
        }
        if (late) this.d.onSwept("paid", id, idx, (await this.settle(id, idx, null)).result.hash);
      } catch (e) {
        this.d.warn(`invoice #${id}: milestone ${idx + 1} waits for its next step: ${errorMessage(e)}`);
      }
    }
  }
}
