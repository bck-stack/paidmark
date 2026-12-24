import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { PARCEL_MAX_FILE_BYTES, parcelProblem, unpackParcel, type ParcelSlip } from "@paidmark/sdk";
import type { DeliveryStore } from "./delivery.js";
import { HttpError, type MilestoneReviewJson } from "./types.js";

/**
 * Deliveries of studios that bill through Paidmark. The studio's browser seals
 * the file; this desk keeps the sealed file, a marked preview and the key, and
 * gives the key out only when the escrow contract says that the milestone was
 * paid. At the upload it opens the file once, so a studio cannot collect for a
 * file that does not open. Whoever runs this server could read a file; the
 * hash of the slip on the ledger shows any change to it.
 */

/** Row size of the remote store. */
const PART_BYTES = 1_000_000;
/** The remote store holds 500 MB; its records and the base64 form need the rest. */
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;
export const PARCEL_BODY_LIMIT = PARCEL_MAX_FILE_BYTES + 512 * 1024;

interface Kept {
  slip: ParcelSlip;
  /** The key, sealed with a secret that is not in the store. */
  sealedKey: string;
  parts: number;
  at: string;
}

/** What a page may show about one delivery. Without the secret of the client's link it learns only that there is one. */
export type ParcelView = { milestone: number; locked: true } | { milestone: number; locked: false; slip: ParcelSlip; preview: string | null; checkedAt: string };

const at = (id: number, idx: number) => `${id}/${idx}`;

export class ParcelDesk {
  private readonly kept = new Map<string, Kept>();
  private readonly wrapKey: Buffer;

  constructor(
    private readonly store: DeliveryStore,
    secret: Buffer,
    private readonly escrow: string,
    private readonly reviewOf: (invoiceId: number) => Promise<MilestoneReviewJson[] | null>,
    /** Milestones that paid the studio something. */
    private readonly paidOf: (invoiceId: number) => Promise<number[]>,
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
    const problem = await parcelProblem(parcel, review.file_hash ?? "");
    if (problem) throw new HttpError(422, problem, "BadParcel");
    const known = this.kept.get(at(id, idx));
    if (known?.slip.sealed === slip.sealed && known.slip.key === slip.key) return { checkedAt: known.at };
    const used = [...this.kept].reduce((n, [k, p]) => (k === at(id, idx) ? n : n + p.slip.size), 0);
    if (used + slip.size > this.maxTotalBytes) throw new HttpError(507, "this server has no room for more files right now", "ParcelsFull");
    const parts = Math.ceil(parcel.sealed.length / PART_BYTES);
    // The record comes last: without it the parts of a broken upload are never read.
    const writes = Array.from({ length: parts }, (_, i) => this.store.putBytes(`file:${at(id, idx)}/${i}`, parcel.sealed.subarray(i * PART_BYTES, (i + 1) * PART_BYTES)));
    if (slip.preview) writes.push(this.store.putBytes(`preview:${at(id, idx)}`, parcel.preview));
    await Promise.all(writes);
    const kept: Kept = { slip, sealedKey: this.wrap(parcel.keyHex), parts, at: new Date().toISOString() };
    await this.store.put(`parcel:${at(id, idx)}`, kept);
    this.kept.set(at(id, idx), kept);
    return { checkedAt: kept.at };
  }

  private knows(kept: Kept, secret: string | undefined): boolean {
    return !!secret && timingSafeEqual(createHash("sha256").update(secret, "utf8").digest(), Buffer.from(kept.slip.link, "hex"));
  }

  async view(id: number, secret: string | undefined): Promise<ParcelView[]> {
    const out: ParcelView[] = [];
    for (const [key, kept] of this.kept) {
      if (!key.startsWith(`${id}/`)) continue;
      const milestone = kept.slip.milestone;
      if (!this.knows(kept, secret)) out.push({ milestone, locked: true });
      else {
        const preview = kept.slip.preview ? await this.store.getBytes(`preview:${key}`) : null;
        out.push({ milestone, locked: false, slip: kept.slip, preview: preview && `data:${kept.slip.previewType};base64,${Buffer.from(preview).toString("base64")}`, checkedAt: kept.at });
      }
    }
    return out.sort((a, b) => a.milestone - b.milestone);
  }

  /** The sealed file and its key, once the contract has paid the milestone out. */
  async open(id: number, idx: number, secret: string | undefined): Promise<{ sealed: Buffer; keyHex: string }> {
    const kept = this.kept.get(at(id, idx));
    if (!kept) throw new HttpError(404, "no file was delivered here", "NoParcel");
    if (!this.knows(kept, secret)) throw new HttpError(403, "open the link that the studio sent you to get this file", "LinkNeeded");
    if (!(await this.paidOf(id)).includes(idx)) throw new HttpError(403, "this file opens when the milestone is paid", "NotPaidYet");
    const parts = await Promise.all(Array.from({ length: kept.parts }, (_, i) => this.store.getBytes(`file:${at(id, idx)}/${i}`)));
    if (parts.some((p) => !p)) throw new HttpError(500, "a part of this file is missing", "ParcelBroken");
    return { sealed: Buffer.concat(parts as Uint8Array[]), keyHex: this.unwrap(kept.sealedKey) };
  }
}
