import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { errorMessage, fromE7, PARCEL_FREE_SQUARES, PARCEL_MAX_FILE_BYTES, PARCEL_MAX_SQUARES_BYTES, openSealed, parcelHash, parcelProblem, unpackParcel, type LockedSale, type ParcelSlip } from "@paidmark/sdk";
import type { DeliveryStore } from "./delivery.js";
import { DEMO_LINK_SECRET, type DemoWork } from "./demo-work.js";
import { squaresProblem } from "./squares.js";
import { HttpError, type InvoiceDetail, type MilestoneReviewJson } from "./types.js";

/**
 * Deliveries of studios that bill through Paidmark. The studio's browser seals
 * the file; this desk keeps the sealed file, a preview, the squares of a
 * picture and the key. The client may take the sealed file and open a few
 * squares before paying. The key goes into the transaction that pays the
 * milestone, and the escrow contract refuses to pay without it. At the upload
 * the desk opens the file once, so a studio cannot collect for a file that
 * does not open. Whoever runs this server could read a file; the hash of the
 * slip on the ledger shows any change to it.
 */

/** Row size of the remote store. */
const PART_BYTES = 1_000_000;
/** The remote store holds 500 MB; its records and the base64 form need the rest. */
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;
export const PARCEL_BODY_LIMIT = PARCEL_MAX_FILE_BYTES + PARCEL_MAX_SQUARES_BYTES + 512 * 1024;

interface Kept {
  slip: ParcelSlip;
  /** The key, sealed with a secret that is not in the store. */
  sealedKey: string;
  parts: number;
  /** Length of every square; all of them are one entry of the store. */
  squareBytes: number[];
  /** Squares the client has opened. */
  picked: number[];
  at: string;
}

/** Pictures of the squares a client has opened, by number. */
export interface OpenSquares {
  opened: { n: number; image: string }[];
  left: number;
}

/** What a page may show about one delivery. Without the secret of the client's link it learns only that there is one. */
export type ParcelView = { milestone: number; locked: true } | { milestone: number; locked: false; slip: ParcelSlip; preview: string | null; squares: OpenSquares | null; checkedAt: string };

const at = (id: number, idx: number) => `${id}/${idx}`;
const total = (sizes: number[]) => sizes.reduce((a, b) => a + b, 0);
const dataUrl = (bytes: Uint8Array, type: string) => `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;

/**
 * The network's error texts repeat the arguments of the refused call, and one
 * of them is the key of a file that nobody has paid for. Such a text ends here.
 */
export async function keepingKey<T>(keyHex: string | null, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    // A text cut short may hold only the first part of the key.
    if (keyHex && `${errorMessage(e, 100_000)} ${String(e)}`.includes(keyHex.slice(0, 8))) {
      throw new HttpError(422, "the network refused this approval; nothing was paid and the file stays locked", "ApprovalRefused");
    }
    throw e;
  }
}

/** One sale as another website may show it: the step the buyer is at. */
export function lockedSale(invoiceId: number, detail: InvoiceDetail, views: ParcelView[]): LockedSale {
  const inv = detail.invoice;
  const reviews = detail.milestoneReview ?? [];
  const waiting = reviews.findIndex((r) => !r.released && !!r.file_hash);
  const next = reviews.findIndex((r) => !r.released);
  const at = waiting >= 0 ? waiting : inv.status === "Draft" ? -1 : next >= 0 ? next : reviews.length - 1;
  const state = inv.status === "Draft" ? "unpaid" : inv.status === "Refunded" ? "ended" : inv.status === "Completed" ? "open" : waiting >= 0 ? "locked" : "working";
  const step = inv.milestones[at];
  const e7 = step ? (BigInt(inv.invoice_amount_e7) * BigInt(step.bps)) / 10_000n : BigInt(inv.invoice_amount_e7);
  const view = views.find((v) => v.milestone === at);
  return { invoiceId, state, label: step?.label ?? inv.reference, amount: `${Number(fromE7(e7)).toFixed(2)} ${inv.invoice_currency}`, preview: view && !view.locked ? view.preview : null };
}

/** One delivery, wherever its parts are kept. */
interface Delivery {
  slip: ParcelSlip;
  at: string;
  picked: number[];
  preview: () => Promise<Uint8Array | null>;
  squares: () => Promise<Uint8Array[]>;
  sealed: () => Promise<Uint8Array>;
  keyHex: () => string;
  /** Remembers the opened squares. */
  save: () => Promise<void>;
}

export class ParcelDesk {
  private readonly kept = new Map<string, Kept>();
  private readonly wrapKey: Buffer;
  /** What visitors of the demo opened, until the next start of the server. */
  private readonly demoPicked = new Map<string, number[]>();
  private readonly squareCache = new Map<string, Uint8Array[]>();

  constructor(
    private readonly store: DeliveryStore,
    secret: Buffer,
    private readonly escrow: string,
    private readonly reviewOf: (invoiceId: number) => Promise<MilestoneReviewJson[] | null>,
    /** Milestones that paid the studio something. */
    private readonly paidOf: (invoiceId: number) => Promise<number[]>,
    private readonly demo: DemoWork | null = null,
    private readonly maxTotalBytes = MAX_TOTAL_BYTES,
  ) {
    this.wrapKey = Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), "paidmark-parcel-keys-v1", 32));
  }

  async load(): Promise<void> {
    for (const { key, value } of await this.store.list("parcel:")) this.kept.set(key.slice("parcel:".length), value as Kept);
  }

  private wrap(keyHex: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.wrapKey, iv);
    return Buffer.concat([iv, c.update(Buffer.from(keyHex, "hex")), c.final(), c.getAuthTag()]).toString("base64");
  }

  private unwrap(sealedKey: string): string {
    const b = Buffer.from(sealedKey, "base64");
    const d = createDecipheriv("aes-256-gcm", this.wrapKey, b.subarray(0, 12));
    d.setAuthTag(b.subarray(-16));
    return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString("hex");
  }

  private async onLedger(id: number, idx: number): Promise<MilestoneReviewJson> {
    const review = (await this.reviewOf(id))?.[idx];
    if (!review) throw new HttpError(502, "the ledger gave no answer about this milestone, try again", "NoReview");
    return review;
  }

  /** Takes one upload, after the slip's hash is on the ledger. The same delivery may be sent again. */
  async accept(id: number, idx: number, body: Uint8Array): Promise<{ checkedAt: string }> {
    let parcel;
    try {
      parcel = unpackParcel(body);
    } catch {
      throw new HttpError(400, "this is not a delivery", "BadParcel");
    }
    const { slip } = parcel;
    if (slip?.escrow !== this.escrow || slip.invoice !== id || slip.milestone !== idx) throw new HttpError(400, "this delivery belongs to another milestone", "BadParcel");
    const review = await this.onLedger(id, idx);
    let problem = await parcelProblem(parcel, review.file_hash ?? "");
    if (!problem && review.key_hash !== slip.key) problem = "the key is not the one the contract asks for";
    if (!problem && slip.squares) problem = await squaresProblem(await openSealed(parcel.sealed, parcel.keyHex), slip.squares, parcel.squares);
    if (problem) throw new HttpError(422, problem, "BadParcel");
    const known = this.kept.get(at(id, idx));
    if (known?.slip.sealed === slip.sealed && known.slip.key === slip.key) return { checkedAt: known.at };
    const used = [...this.kept].reduce((n, [k, p]) => (k === at(id, idx) ? n : n + p.slip.size + total(p.squareBytes)), 0);
    const squareBytes = parcel.squares.map((s) => s.length);
    if (used + slip.size + total(squareBytes) > this.maxTotalBytes) throw new HttpError(507, "this server has no room for more files right now", "ParcelsFull");
    const parts = Math.ceil(parcel.sealed.length / PART_BYTES);
    // The record comes last: without it the parts of a broken upload are never read.
    const writes = Array.from({ length: parts }, (_, i) => this.store.putBytes(`file:${at(id, idx)}/${i}`, parcel.sealed.subarray(i * PART_BYTES, (i + 1) * PART_BYTES)));
    if (slip.preview) writes.push(this.store.putBytes(`preview:${at(id, idx)}`, parcel.preview));
    const strip = Buffer.concat(parcel.squares);
    for (let i = 0; i * PART_BYTES < strip.length; i++) writes.push(this.store.putBytes(`squares:${at(id, idx)}/${i}`, strip.subarray(i * PART_BYTES, (i + 1) * PART_BYTES)));
    await Promise.all(writes);
    const kept: Kept = { slip, sealedKey: this.wrap(parcel.keyHex), parts, squareBytes, picked: [], at: new Date().toISOString() };
    await this.store.put(`parcel:${at(id, idx)}`, kept);
    this.kept.set(at(id, idx), kept);
    return { checkedAt: kept.at };
  }

  private knows(slip: ParcelSlip, secret: string | undefined): boolean {
    const hash = (text: string) => createHash("sha256").update(text, "utf8").digest();
    const wanted = Buffer.from(slip.link, "hex");
    return timingSafeEqual(hash(DEMO_LINK_SECRET), wanted) || (!!secret && timingSafeEqual(hash(secret), wanted));
  }

  /** The parts of one stored entry that is cut into rows. */
  private async rows(name: string, count: number): Promise<Buffer> {
    const parts = await Promise.all(Array.from({ length: count }, (_, i) => this.store.getBytes(`${name}/${i}`)));
    if (parts.some((p) => !p)) throw new HttpError(500, "a part of this file is missing", "ParcelBroken");
    return Buffer.concat(parts as Uint8Array[]);
  }

  private async find(id: number, idx: number, review?: MilestoneReviewJson): Promise<Delivery | null> {
    const key = at(id, idx);
    const kept = this.kept.get(key);
    if (kept) {
      const { slip, squareBytes } = kept;
      return {
        slip,
        at: kept.at,
        picked: kept.picked,
        preview: async () => (slip.preview ? this.store.getBytes(`preview:${key}`) : null),
        squares: async () => {
          let cut = this.squareCache.get(key);
          if (!cut) {
            const strip = await this.rows(`squares:${key}`, Math.ceil(total(squareBytes) / PART_BYTES));
            let from = 0;
            cut = squareBytes.map((n) => strip.subarray(from, (from += n)));
            this.squareCache.set(key, cut);
            if (this.squareCache.size > 8) this.squareCache.delete(this.squareCache.keys().next().value!);
          }
          return cut;
        },
        sealed: () => this.rows(`file:${key}`, kept.parts),
        keyHex: () => this.unwrap(kept.sealedKey),
        save: () => this.store.put(`parcel:${key}`, kept),
      };
    }
    if (!this.demo) return null;
    const r = review ?? (await this.onLedger(id, idx));
    if (!r.key_hash || r.key_hash !== (await this.demo.keyHash(id, idx))) return null;
    // The ledger says which of the two pictures it was. Neither fits when the demo had other ones at the time.
    let parcel = await this.demo.parcel(id, idx);
    if ((await parcelHash(parcel.slip)) !== r.file_hash) parcel = await this.demo.parcel(id, idx, true);
    if ((await parcelHash(parcel.slip)) !== r.file_hash) return null;
    let picked = this.demoPicked.get(key);
    if (!picked) {
      this.demoPicked.set(key, (picked = []));
      if (this.demoPicked.size > 2_000) this.demoPicked.delete(this.demoPicked.keys().next().value!);
    }
    return {
      slip: parcel.slip,
      at: new Date(Number(r.delivered_at) * 1000).toISOString(),
      picked,
      preview: async () => parcel.preview,
      squares: async () => parcel.squares,
      sealed: async () => parcel.sealed,
      keyHex: () => parcel.keyHex,
      save: async () => undefined,
    };
  }

  private async openedSquares(d: Delivery): Promise<OpenSquares | null> {
    const grid = d.slip.squares;
    if (!grid) return null;
    const cut = d.picked.length > 0 ? await d.squares() : [];
    return { opened: d.picked.map((n) => ({ n, image: dataUrl(cut[n]!, grid.type) })), left: PARCEL_FREE_SQUARES - d.picked.length };
  }

  async view(id: number, secret: string | undefined): Promise<ParcelView[]> {
    const out: ParcelView[] = [];
    const reviews = (await this.reviewOf(id)) ?? [];
    for (const [milestone, review] of reviews.entries()) {
      const d = review.file_hash ? await this.find(id, milestone, review) : null;
      if (!d) continue;
      if (!this.knows(d.slip, secret)) out.push({ milestone, locked: true });
      else {
        const [preview, squares] = await Promise.all([d.preview(), this.openedSquares(d)]);
        out.push({ milestone, locked: false, slip: d.slip, preview: preview && dataUrl(preview, d.slip.previewType!), squares, checkedAt: d.at });
      }
    }
    return out;
  }

  private async mine(id: number, idx: number, secret: string | undefined): Promise<Delivery> {
    const d = await this.find(id, idx);
    if (!d) throw new HttpError(404, "no file was delivered here", "NoParcel");
    if (!this.knows(d.slip, secret)) throw new HttpError(403, "open the link that the studio sent you to get this file", "LinkNeeded");
    return d;
  }

  /** Opens one square of the picture for the client. The choice stays, and there are only a few. */
  async openSquare(id: number, idx: number, n: number, secret: string | undefined): Promise<OpenSquares> {
    const d = await this.mine(id, idx, secret);
    if (!d.slip.squares || n >= d.slip.squares.hashes.length) throw new HttpError(404, "this delivery has no such square", "NoSquare");
    if (!d.picked.includes(n)) {
      if (d.picked.length >= PARCEL_FREE_SQUARES) throw new HttpError(409, `you have opened your ${PARCEL_FREE_SQUARES} squares; the rest opens with the payment`, "SquaresUsed");
      d.picked.push(n);
      await d.save();
    }
    return (await this.openedSquares(d))!;
  }

  /** The sealed file. It is worthless without the key, so the client may have it before paying. */
  async sealed(id: number, idx: number, secret: string | undefined): Promise<Uint8Array> {
    return (await this.mine(id, idx, secret)).sealed();
  }

  /**
   * The key for the transaction that pays this milestone. Null when the file
   * was not locked, or went another way than through this server.
   */
  async keyFor(id: number, idx: number, review: MilestoneReviewJson | undefined): Promise<string | null> {
    if (!review?.key_hash) return null;
    const d = await this.find(id, idx, review);
    return d?.slip.key === review.key_hash ? d.keyHex() : null;
  }

  /** The key of a milestone that was settled by a split or an arbiter, where no key went on the ledger. */
  async key(id: number, idx: number, secret: string | undefined): Promise<string> {
    const d = await this.mine(id, idx, secret);
    if (!(await this.paidOf(id)).includes(idx)) throw new HttpError(403, "this file opens when the milestone is paid", "NotPaidYet");
    return d.keyHex();
  }
}
