import { createHash, timingSafeEqual } from "node:crypto";
import {
  PARCEL_MAX_FILE_BYTES, PARCEL_MAX_SAMPLES_BYTES, checkParcel, errorMessage, freeSamples, fromE7, openPieces, openSample, parcelHash, sameSamples, sampleKeys, sealedSample, unpackParcel,
  type BadPiece, type LockedSale, type OnLedger, type ParcelSlip,
} from "@paidmark/sdk";
import { Box } from "./box.js";
import type { DeliveryStore } from "./delivery.js";
import { DEMO_LINK_SECRET, type DemoWork } from "./demo-work.js";
import { squaresProblem } from "./squares.js";
import { HttpError, type InvoiceDetail, type MilestoneReviewJson } from "./types.js";

/**
 * Deliveries of studios that bill through Paidmark. The studio's browser seals
 * the file piece by piece; this desk keeps the sealed pieces, a preview and,
 * when the studio wants it so, the key. The client may take the sealed file
 * and open a few samples before paying. The key comes out when the escrow has
 * set the money for this milestone aside.
 *
 * With the key this desk opens every file once at the upload, so a studio
 * cannot collect for a file that does not open. A studio that keeps the key
 * on its own device hides the file from this server too; then its device
 * answers for samples and key, and the client's check decides about the money.
 */

/** Row size of the remote store. */
const PART_BYTES = 1_000_000;
/** The remote store holds 500 MB; its records and the base64 form need the rest. */
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;
/** What one studio may have here at a time. */
const MAX_STUDIO_BYTES = 60 * 1024 * 1024;
/** How long the sealed file stays after its milestone was settled, and how long without any news. */
export const KEEP_SETTLED_MS = 14 * 86_400_000;
export const KEEP_IDLE_MS = 120 * 86_400_000;
export const PARCEL_BODY_LIMIT = PARCEL_MAX_FILE_BYTES + PARCEL_MAX_SAMPLES_BYTES + 1024 * 1024;

interface Kept {
  slip: ParcelSlip;
  /** The key, sealed with a secret that is not in the store. Null while only the studio has it. */
  sealedKey: string | null;
  /** The stored bytes lie under a second lock whose key is only in the client's link. */
  covered?: true;
  /** Lead contractor of the invoice. */
  by: string;
  parts: number;
  /** Whether this server has compared the samples with the file; null when it cannot. */
  compared: boolean | null;
  /** Samples the client has chosen. */
  picked: number[];
  /** Keys of samples, as the studio's device answered. */
  given: Record<number, string[]>;
  at: string;
  /** When the milestone was first seen settled. */
  settledAt?: string;
  /** The sealed file was deleted. */
  gone?: true;
}

/**
 * What the client chose. `sealed` is base64; the page opens it with `keys` and
 * compares it with the ledger itself. It is empty when only the client can see
 * the file: the page then takes the pieces from its own copy.
 */
export interface OpenSamples {
  opened: { n: number; sealed: string; keys: string[] }[];
  /** Chosen, but the studio's device has not answered yet. */
  waiting: number[];
  left: number;
}

export interface FileKey {
  keyHex: string | null;
  waitsFor: "approval" | "studio" | null;
}

/** What a page may show about one delivery. Without the secret of the client's link it learns only that there is one. */
export type ParcelView =
  | { milestone: number; locked: true }
  | { milestone: number; locked: false; slip: ParcelSlip; preview: string | null; samples: OpenSamples | null; compared: boolean | null; checkedAt: string; gone: boolean };

const at = (id: number, idx: number) => `${id}/${idx}`;
const dataUrl = (bytes: Uint8Array, type: string) => `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
const ledgerOf = (r: MilestoneReviewJson | undefined): OnLedger => ({ fileHash: r?.file_hash ?? null, keyHash: r?.key_hash ?? null, piecesRoot: r?.pieces_root ?? null });
/** The money for this milestone is set aside for the contractor, so the client gets the key. */
const awarded = (r: MilestoneReviewJson) => r.awarded_at !== "0" && (r.award_bps ?? 0) > 0;

/** The ways a key can stand in a text: hex, base64 at any offset, or a list of bytes. The first part is enough, since a text may be cut short. */
function tracesOf(keyHex: string): string[] {
  const key = Buffer.from(keyHex, "hex");
  const base64 = [0, 1, 2].flatMap((shift) => {
    const whole = Buffer.concat([Buffer.alloc(shift), key]).toString("base64").slice(shift && 4, 14);
    return [whole, whole.replace(/\+/g, "-").replace(/\//g, "_")];
  });
  const list = [...key.subarray(0, 5)];
  return [keyHex.slice(0, 8), ...base64, list.join(","), list.join(", "), list.join(" ")];
}

/**
 * The network's error texts repeat the arguments of the refused call, and one
 * of them is the key of a file. Such a text ends here.
 */
export async function keepingKey<T>(keyHex: string | null, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    const text = `${errorMessage(e, 100_000)} ${String(e)}`;
    if (keyHex && (text.toLowerCase().includes(keyHex.slice(0, 8)) || tracesOf(keyHex).some((t) => text.includes(t)))) {
      throw new HttpError(422, "the network refused to open this file; nothing was paid and it stays locked", "OpeningRefused");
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
  const open = waiting >= 0 && !!reviews[waiting]!.file_key;
  const state = inv.status === "Draft" ? "unpaid" : inv.status === "Refunded" ? "ended" : inv.status === "Completed" || open ? "open" : waiting >= 0 ? "locked" : "working";
  const step = inv.milestones[at];
  const e7 = step ? (BigInt(inv.invoice_amount_e7) * BigInt(step.bps)) / 10_000n : BigInt(inv.invoice_amount_e7);
  const view = views.find((v) => v.milestone === at);
  return { invoiceId, state, label: step?.label ?? inv.reference, amount: `${Number(fromE7(e7)).toFixed(2)} ${inv.invoice_currency}`, preview: view && !view.locked ? view.preview : null };
}

/** One delivery, wherever its parts are kept. */
interface Delivery {
  slip: ParcelSlip;
  at: string;
  compared: boolean | null;
  gone: boolean;
  picked: number[];
  given: Record<number, string[]>;
  preview: () => Promise<Uint8Array | null>;
  leaves: () => Promise<Uint8Array>;
  sealed: () => Promise<Uint8Array>;
  covered: boolean;
  /** Null while only the studio has it. */
  keyHex: () => string | null;
  /** Remembers the chosen samples. */
  save: () => Promise<void>;
}

export interface ParcelDeskOptions {
  store: DeliveryStore;
  secret: Buffer;
  escrow: string;
  reviewOf: (invoiceId: number) => Promise<MilestoneReviewJson[] | null>;
  /** Lead contractor of an invoice, whose files share one limit. */
  leadOf: (invoiceId: number) => Promise<string>;
  demo?: DemoWork | null;
  maxTotalBytes?: number;
  maxStudioBytes?: number;
  now?: () => number;
}

export class ParcelDesk {
  private readonly kept = new Map<string, Kept>();
  private readonly box: Box;
  /** What visitors of the demo chose, until the next start of the server. */
  private readonly demoPicked = new Map<string, number[]>();
  /** Sealed files read lately; one look at a delivery asks for the same one several times. */
  private readonly sealedCache = new Map<string, Promise<Uint8Array>>();
  private readonly store: DeliveryStore;
  private readonly now: () => number;

  constructor(private readonly o: ParcelDeskOptions) {
    this.store = o.store;
    this.now = o.now ?? Date.now;
    this.box = new Box(o.secret, "paidmark-parcel-keys-v1");
  }

  async load(): Promise<void> {
    for (const { key, value } of await this.store.list("parcel:")) this.kept.set(key.slice("parcel:".length), value as Kept);
  }

  private wrap(keyHex: string): string {
    return this.box.shut(Buffer.from(keyHex, "hex"));
  }

  private async onLedger(id: number, idx: number): Promise<MilestoneReviewJson> {
    const review = (await this.o.reviewOf(id))?.[idx];
    if (!review) throw new HttpError(502, "the ledger gave no answer about this milestone, try again", "NoReview");
    return review;
  }

  /** Bytes of the files that are still here. */
  private used(but: string, by?: string): number {
    let n = 0;
    for (const [k, p] of this.kept) {
      if (k !== but && !p.gone && (by === undefined || p.by === by)) {
        const samples = (p.slip.samples?.sizes ?? []).reduce((a, b) => a + b, 0);
        n += p.slip.v === 3 ? samples : p.slip.v === 4 ? p.slip.size : p.slip.size + samples;
      }
    }
    return n;
  }

  /** Takes one upload, after its hashes are on the ledger. The same delivery may be sent again. */
  async accept(id: number, idx: number, body: Uint8Array): Promise<{ checkedAt: string }> {
    let parcel;
    try {
      parcel = unpackParcel(body);
    } catch {
      throw new HttpError(400, "this is not a delivery", "BadParcel");
    }
    const { slip } = parcel;
    if (slip?.escrow !== this.o.escrow || slip.invoice !== id || slip.milestone !== idx) throw new HttpError(400, "this delivery belongs to another milestone", "BadParcel");
    // Samples beside the file can only be compared by someone who can open both.
    if (slip.v === 2 && slip.keyAt === "studio" && slip.samples) {
      throw new HttpError(422, "a delivery whose key stays with the studio needs samples that are parts of the file itself", "BadParcel");
    }
    const checked = await checkParcel(parcel, ledgerOf(await this.onLedger(id, idx)));
    if (checked.problem !== null) throw new HttpError(422, checked.problem, "BadParcel");
    let compared: boolean | null = null;
    if (slip.v !== 2) {
      // The parts are the file, so nothing is left to compare. Unopened squares are looked at by the client's device.
      compared = checked.opened || slip.v === 4 ? true : null;
    } else if (checked.opened && slip.samples) {
      const { file, samples } = checked.opened;
      const problem = slip.samples.grid ? await squaresProblem(file!, slip.samples.grid, samples) : null;
      if (problem) throw new HttpError(422, problem, "BadParcel");
      compared = slip.samples.grid ? true : sameSamples(file!, slip.name, slip.samples.labels, samples);
      if (!compared) throw new HttpError(422, "the samples were not made from the locked file", "BadParcel");
    }
    const key = at(id, idx);
    const known = this.kept.get(key);
    if (known && !known.gone && known.slip.pieces === slip.pieces && known.slip.key === slip.key) return { checkedAt: known.at };
    const by = await this.o.leadOf(id);
    if (this.used(key, by) + parcel.sealed.length > (this.o.maxStudioBytes ?? MAX_STUDIO_BYTES)) {
      throw new HttpError(507, `your deliveries here have reached ${(this.o.maxStudioBytes ?? MAX_STUDIO_BYTES) / 1_048_576} MB; there is room again when some of them are paid or refunded`, "StudioFull");
    }
    if (this.used(key) + parcel.sealed.length > (this.o.maxTotalBytes ?? MAX_TOTAL_BYTES)) throw new HttpError(507, "this server has no room for more files right now", "ParcelsFull");
    const parts = Math.ceil(parcel.sealed.length / PART_BYTES);
    // The record comes last: without it the parts of a broken upload are never read.
    const writes = Array.from({ length: parts }, (_, i) => this.store.putBytes(`file:${key}/${i}`, parcel.sealed.subarray(i * PART_BYTES, (i + 1) * PART_BYTES)));
    writes.push(this.store.putBytes(`leaves:${key}`, parcel.leaves));
    if (slip.preview) writes.push(this.store.putBytes(`preview:${key}`, parcel.preview));
    await Promise.all(writes);
    const kept: Kept = { slip, sealedKey: parcel.keyHex && this.wrap(parcel.keyHex), ...(parcel.covered ? { covered: true } : {}), by, parts, compared, picked: [], given: {}, at: new Date(this.now()).toISOString() };
    await this.store.put(`parcel:${key}`, kept);
    this.kept.set(key, kept);
    this.sealedCache.delete(key);
    return { checkedAt: kept.at };
  }

  private knows(slip: ParcelSlip, secret: string | undefined): boolean {
    const hash = (text: string) => createHash("sha256").update(text, "utf8").digest();
    const wanted = Buffer.from(slip.link, "hex");
    return timingSafeEqual(hash(DEMO_LINK_SECRET), wanted) || (!!secret && timingSafeEqual(hash(secret), wanted));
  }

  /** The sealed file of a stored delivery, put together from its rows. */
  private rows(key: string, count: number): Promise<Uint8Array> {
    let p = this.sealedCache.get(key);
    if (!p) {
      p = Promise.all(Array.from({ length: count }, (_, i) => this.store.getBytes(`file:${key}/${i}`))).then((parts) => {
        if (parts.some((x) => !x)) throw new HttpError(500, "a part of this file is missing", "ParcelBroken");
        return new Uint8Array(Buffer.concat(parts as Uint8Array[]));
      });
      this.sealedCache.set(key, p);
      if (this.sealedCache.size > 6) this.sealedCache.delete(this.sealedCache.keys().next().value!);
      p.catch(() => this.sealedCache.delete(key));
    }
    return p;
  }

  private async find(id: number, idx: number, review?: MilestoneReviewJson): Promise<Delivery | null> {
    const key = at(id, idx);
    const kept = this.kept.get(key);
    if (kept) {
      const { slip } = kept;
      const here = () => {
        if (kept.gone) throw new HttpError(410, "the sealed file was deleted here some time after the milestone was settled", "ParcelGone");
      };
      return {
        slip,
        at: kept.at,
        compared: kept.compared,
        gone: !!kept.gone,
        picked: kept.picked,
        given: kept.given,
        preview: async () => (slip.preview ? this.store.getBytes(`preview:${key}`) : null),
        leaves: async () => {
          here();
          const leaves = await this.store.getBytes(`leaves:${key}`);
          if (!leaves) throw new HttpError(500, "a part of this file is missing", "ParcelBroken");
          return leaves;
        },
        sealed: async () => {
          here();
          return this.rows(key, kept.parts);
        },
        covered: !!kept.covered,
        keyHex: () => kept.sealedKey && this.box.open(kept.sealedKey).toString("hex"),
        save: () => this.store.put(`parcel:${key}`, kept),
      };
    }
    if (!this.o.demo) return null;
    const r = review ?? (await this.onLedger(id, idx));
    if (!r.key_hash || r.key_hash !== (await this.o.demo.keyHash(id, idx))) return null;
    // The ledger says which of its files the demo studio delivered. None fits when it had other ones at the time.
    const parcel = await this.o.demo.match(id, idx, r.file_hash ?? "");
    if (!parcel) return null;
    let picked = this.demoPicked.get(key);
    if (!picked) {
      this.demoPicked.set(key, (picked = []));
      if (this.demoPicked.size > 2_000) this.demoPicked.delete(this.demoPicked.keys().next().value!);
    }
    return {
      slip: parcel.slip,
      at: new Date(Number(r.delivered_at) * 1000).toISOString(),
      compared: parcel.slip.keyAt === "server" ? true : null,
      gone: false,
      picked,
      given: {},
      preview: async () => parcel.preview,
      leaves: async () => parcel.leaves,
      sealed: async () => parcel.sealed,
      covered: false,
      keyHex: () => parcel.keyHex,
      save: async () => undefined,
    };
  }

  private async openSamples(d: Delivery): Promise<OpenSamples | null> {
    if (!d.slip.samples) return null;
    const keyHex = d.keyHex();
    const keysOf = (n: number) => (keyHex ? sampleKeys(d.slip, keyHex, n) : (d.given[n] ?? null));
    const sealed = d.picked.length > 0 && !d.gone && !d.covered ? await d.sealed() : null;
    const opened: OpenSamples["opened"] = [];
    const waiting: number[] = [];
    for (const n of d.picked) {
      const keys = keysOf(n);
      if (!keys) waiting.push(n);
      // The client has the pieces already and is the only one who can see them.
      else if (d.covered) opened.push({ n, sealed: "", keys });
      else if (sealed) {
        opened.push({ n, sealed: Buffer.from(sealedSample(d.slip, sealed, n)).toString("base64"), keys });
      }
    }
    return { opened, waiting, left: Math.max(0, freeSamples(d.slip.samples) - d.picked.length) };
  }

  async view(id: number, secret: string | undefined): Promise<ParcelView[]> {
    const out: ParcelView[] = [];
    const reviews = (await this.o.reviewOf(id)) ?? [];
    for (const [milestone, review] of reviews.entries()) {
      const d = review.file_hash ? await this.find(id, milestone, review) : null;
      if (!d) continue;
      if (!this.knows(d.slip, secret)) out.push({ milestone, locked: true });
      else {
        const [preview, samples] = await Promise.all([d.preview(), this.openSamples(d)]);
        out.push({ milestone, locked: false, slip: d.slip, preview: preview && dataUrl(preview, d.slip.previewType!), samples, compared: d.compared, checkedAt: d.at, gone: d.gone });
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

  /** Opens one sample for the client. The choice stays, and there are only a few. */
  async openSample(id: number, idx: number, n: number, secret: string | undefined): Promise<OpenSamples> {
    const d = await this.mine(id, idx, secret);
    if (!d.slip.samples || n >= d.slip.samples.sizes.length) throw new HttpError(404, "this delivery has no such sample", "NoSample");
    if (!d.picked.includes(n)) {
      const free = freeSamples(d.slip.samples);
      if (d.picked.length >= free) throw new HttpError(409, `you have opened your ${free} samples; the rest opens when you approve`, "SamplesUsed");
      d.picked.push(n);
      await d.save();
    }
    return (await this.openSamples(d))!;
  }

  /** The answer of a studio's device about one sample its client chose. The keys prove themselves: they open what the ledger names. */
  async giveSample(id: number, idx: number, n: number, keys: string[]): Promise<{ taken: true }> {
    const kept = this.kept.get(at(id, idx));
    if (!kept?.picked.includes(n)) throw new HttpError(409, "the client has not chosen this sample", "NotChosen");
    if (!kept.given[n]) {
      const d = (await this.find(id, idx))!;
      const [leaves, sealed] = await Promise.all([d.leaves(), d.sealed()]);
      if (!openSample(kept.slip, leaves, n, sealedSample(kept.slip, sealed, n), keys)) throw new HttpError(422, "these keys do not open the sample", "WrongKey");
      kept.given[n] = keys;
      await d.save();
    }
    return { taken: true };
  }

  /** The sealed file. It is worthless without the key, so the client may have it before paying. */
  async sealed(id: number, idx: number, secret: string | undefined): Promise<Uint8Array> {
    return (await this.mine(id, idx, secret)).sealed();
  }

  /** The two hashes of every piece, which lead to the root on the ledger. */
  async leaves(id: number, idx: number, secret: string | undefined): Promise<Uint8Array> {
    return (await this.mine(id, idx, secret)).leaves();
  }

  /** Whether the file of a delivery is here, whoever has its key. */
  async has(id: number, idx: number, review: MilestoneReviewJson): Promise<boolean> {
    return (await this.find(id, idx, review)) !== null;
  }

  /** The key for `open_delivery`. Null when the file was not locked, went another way than through this server, or its studio keeps the key. */
  async keyFor(id: number, idx: number, review: MilestoneReviewJson | undefined): Promise<string | null> {
    if (!review?.key_hash) return null;
    if (review.file_key) return review.file_key;
    const d = await this.find(id, idx, review);
    return d?.slip.key === review.key_hash ? d.keyHex() : null;
  }

  /**
   * The key of a delivery whose money is set aside: from the ledger, or from
   * here a moment earlier. Null as long as the client has not approved, or the
   * studio's device, which alone has the key, has not sent it.
   */
  async key(id: number, idx: number, secret: string | undefined): Promise<FileKey> {
    const d = await this.mine(id, idx, secret);
    const review = await this.onLedger(id, idx);
    if (review.file_key) return { keyHex: review.file_key, waitsFor: null };
    if (!awarded(review)) return { keyHex: null, waitsFor: "approval" };
    const keyHex = d.keyHex();
    return { keyHex, waitsFor: keyHex ? null : "studio" };
  }

  /** The key from a studio that kept it, once the contract has set the money aside. */
  async giveKey(id: number, idx: number, keyHex: string): Promise<void> {
    const kept = this.kept.get(at(id, idx));
    if (!kept) throw new HttpError(404, "no file was delivered here", "NoParcel");
    if (createHash("sha256").update(Buffer.from(keyHex, "hex")).digest("hex") !== kept.slip.key) throw new HttpError(422, "this is not the key of the delivery", "WrongKey");
    if (kept.sealedKey) return;
    if (!awarded(await this.onLedger(id, idx))) throw new HttpError(409, "the client has not approved yet; keep the key until then", "TooEarly");
    kept.sealedKey = this.wrap(keyHex);
    await this.store.put(`parcel:${at(id, idx)}`, kept);
  }

  /** Opens a delivery whose key is on the ledger; the first piece that is not as promised, or null. */
  async badPiece(id: number, idx: number, review: MilestoneReviewJson): Promise<BadPiece | null> {
    if (!review.file_key) return null;
    const d = await this.find(id, idx, review);
    // Under the second lock only the client's device can look.
    if (!d || d.gone || d.covered) return null;
    const [leaves, sealed] = await Promise.all([d.leaves(), d.sealed()]);
    return (await openPieces(d.slip, leaves, sealed, review.file_key)).bad;
  }

  /** Deletes sealed files of milestones that were settled two weeks ago, or never moved for months. */
  async tidy(): Promise<number> {
    let deleted = 0;
    for (const [key, p] of this.kept) {
      if (p.gone) continue;
      const age = this.now() - Date.parse(p.at);
      if (!p.settledAt) {
        const [id, idx] = key.split("/").map(Number) as [number, number];
        const review = (await this.o.reviewOf(id).catch(() => null))?.[idx];
        // A refunded milestone loses its review; a missing answer proves nothing.
        if (review && (review.released || review.file_hash !== (await parcelHash(p.slip)))) {
          p.settledAt = new Date(this.now()).toISOString();
          await this.store.put(`parcel:${key}`, p);
        }
      }
      if (age < KEEP_IDLE_MS && !(p.settledAt && this.now() - Date.parse(p.settledAt) > KEEP_SETTLED_MS)) continue;
      const nothing = new Uint8Array();
      await Promise.all([...Array.from({ length: p.parts }, (_, i) => `file:${key}/${i}`), `leaves:${key}`].map((k) => this.store.putBytes(k, nothing)));
      p.gone = true;
      await this.store.put(`parcel:${key}`, p);
      this.sealedCache.delete(key);
      deleted++;
    }
    return deleted;
  }
}
