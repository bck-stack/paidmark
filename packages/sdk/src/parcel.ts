/**
 * A delivery that opens with the payment.
 *
 * The contractor's browser seals the finished file with a fresh key and writes
 * a slip that names every part by its SHA-256. The hash of the slip is what
 * `mark_milestone_delivered` puts on the ledger, so before the client decides,
 * the contractor is bound to one exact file, one preview and one key. The host
 * hands the key out only when the escrow contract says that the milestone was
 * paid. Browser-safe: Web Crypto only.
 */
import { bytesToHex, concatBytes, hexToBytes } from "./bytes.js";

/** The largest file that travels with a delivery. */
export const PARCEL_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const PARCEL_MAX_PREVIEW_BYTES = 400_000;
const MAX_HEAD_BYTES = 8_000;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface ParcelSlip {
  v: 1;
  escrow: string;
  invoice: number;
  milestone: number;
  name: string;
  type: string;
  size: number;
  /** SHA-256 of the finished file. */
  file: string;
  /** SHA-256 of the sealed file. */
  sealed: string;
  /** SHA-256 of the key that opens it. */
  key: string;
  /** SHA-256 and type of the marked preview, or null when the contractor gave none. */
  preview: string | null;
  previewType: string | null;
  /** SHA-256 of the secret in the client's link; only its holder may see the preview and fetch the file. */
  link: string;
}

export interface Parcel {
  slip: ParcelSlip;
  keyHex: string;
  preview: Uint8Array;
  sealed: Uint8Array;
}

const FIELDS = ["v", "escrow", "invoice", "milestone", "name", "type", "size", "file", "sealed", "key", "preview", "previewType", "link"] as const satisfies readonly (keyof ParcelSlip)[];
const PREVIEW_TYPES = new Set(["image/webp", "image/jpeg", "image/png"]);
const HASH = /^[0-9a-f]{64}$/;

const own = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b);

export async function sha256HexOf(bytes: Uint8Array): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", own(bytes))));
}

export const parcelLinkHash = (secret: string): Promise<string> => sha256HexOf(new TextEncoder().encode(secret));

/** The hash that goes on the ledger: SHA-256 of the slip's fields as JSON, in one fixed order. */
export function parcelHash(slip: ParcelSlip): Promise<string> {
  return sha256HexOf(new TextEncoder().encode(JSON.stringify(FIELDS.map((f) => [f, slip[f]]))));
}

const importKey = (keyHex: string, use: "encrypt" | "decrypt") => crypto.subtle.importKey("raw", own(hexToBytes(keyHex)), "AES-GCM", false, [use]);

/** Seals `file`. The nonce comes from the key, which seals one file only, so a repeat gives the same bytes. */
async function seal(file: Uint8Array, keyHex: string): Promise<Uint8Array> {
  const iv = hexToBytes(await sha256HexOf(concatBytes(new TextEncoder().encode("paidmark-parcel-v1"), hexToBytes(keyHex)))).slice(0, IV_BYTES);
  return concatBytes(iv, new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: own(iv) }, await importKey(keyHex, "encrypt"), own(file))));
}

/** Opens a sealed file; throws when the key is wrong or a byte was changed. */
export async function openSealed(sealed: Uint8Array, keyHex: string): Promise<Uint8Array> {
  const iv = own(sealed.slice(0, IV_BYTES));
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await importKey(keyHex, "decrypt"), own(sealed.slice(IV_BYTES))));
}

export async function makeParcel(input: {
  escrow: string;
  invoice: number;
  milestone: number;
  name: string;
  type: string;
  file: Uint8Array;
  preview?: { bytes: Uint8Array; type: string } | null;
  linkSecret: string;
  /** Repeats an earlier delivery of the same file. */
  keyHex?: string;
}): Promise<Parcel> {
  if (input.file.length === 0) throw new Error("this file is empty");
  if (input.file.length > PARCEL_MAX_FILE_BYTES) throw new Error(`this file has ${(input.file.length / 1_048_576).toFixed(1)} MB; up to ${PARCEL_MAX_FILE_BYTES / 1_048_576} MB can be delivered here`);
  const keyHex = input.keyHex ?? bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const sealed = await seal(input.file, keyHex);
  const preview = input.preview?.bytes ?? new Uint8Array();
  const slip: ParcelSlip = {
    v: 1,
    escrow: input.escrow,
    invoice: input.invoice,
    milestone: input.milestone,
    name: input.name.slice(0, 120) || "file",
    type: input.type.slice(0, 100) || "application/octet-stream",
    size: input.file.length,
    file: await sha256HexOf(input.file),
    sealed: await sha256HexOf(sealed),
    key: await sha256HexOf(hexToBytes(keyHex)),
    preview: input.preview ? await sha256HexOf(preview) : null,
    previewType: input.preview?.type ?? null,
    link: await parcelLinkHash(input.linkSecret),
  };
  return { slip, keyHex, preview, sealed };
}

/** Why `value` is not a slip, or null. */
export function slipProblem(value: unknown): string | null {
  const s = value as ParcelSlip | null;
  if (!s || typeof s !== "object" || s.v !== 1) return "the delivery slip has an unknown version";
  if (Object.keys(s).length !== FIELDS.length || FIELDS.some((f) => !(f in s))) return "the delivery slip has missing or extra fields";
  if (typeof s.escrow !== "string" || !Number.isSafeInteger(s.invoice) || !Number.isSafeInteger(s.milestone) || !Number.isSafeInteger(s.size)) return "the delivery slip has a wrong field";
  if (typeof s.name !== "string" || !s.name || s.name.length > 120 || typeof s.type !== "string" || s.type.length > 100) return "the delivery slip has a wrong file name or type";
  if ([s.file, s.sealed, s.key, s.link].some((h) => typeof h !== "string" || !HASH.test(h))) return "the delivery slip has a wrong hash";
  if (s.preview === null ? s.previewType !== null : !HASH.test(s.preview) || !PREVIEW_TYPES.has(s.previewType ?? "")) return "the delivery slip has a wrong preview";
  return null;
}

/**
 * Checks a whole parcel against the hash on the ledger, opens it once and
 * compares the file inside. Null when every part is what the slip says.
 */
export async function parcelProblem(p: Parcel, ledgerHash: string): Promise<string | null> {
  const { slip } = p;
  const wrong = slipProblem(slip);
  if (wrong) return wrong;
  if ((await parcelHash(slip)) !== ledgerHash) return "this is not the delivery whose hash is on the ledger";
  if (slip.size > PARCEL_MAX_FILE_BYTES || p.sealed.length !== slip.size + IV_BYTES + TAG_BYTES || p.preview.length > PARCEL_MAX_PREVIEW_BYTES) return "a part of the delivery has a wrong size";
  if (slip.preview === null ? p.preview.length > 0 : (await sha256HexOf(p.preview)) !== slip.preview) return "the preview is not the one on the slip";
  if ((await sha256HexOf(p.sealed)) !== slip.sealed) return "the sealed file is not the one on the slip";
  if (!HASH.test(p.keyHex) || (await sha256HexOf(hexToBytes(p.keyHex))) !== slip.key) return "the key is not the one on the slip";
  const file = await openSealed(p.sealed, p.keyHex).catch(() => null);
  if (!file) return "the key does not open the sealed file";
  return (await sha256HexOf(file)) === slip.file ? null : "the file inside is not the one on the slip";
}

/** One upload: the length of the head, the head as JSON, the preview, the sealed file. */
export function packParcel(p: Parcel): Uint8Array {
  const head = new TextEncoder().encode(JSON.stringify({ slip: p.slip, keyHex: p.keyHex, previewBytes: p.preview.length }));
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, head.length);
  return concatBytes(length, head, p.preview, p.sealed);
}

export function unpackParcel(body: Uint8Array): Parcel {
  const headBytes = body.length >= 4 ? new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0) : 0;
  if (headBytes === 0 || headBytes > MAX_HEAD_BYTES || body.length < 4 + headBytes) throw new Error("not a delivery");
  const head = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + headBytes))) as { slip: ParcelSlip; keyHex: string; previewBytes: number };
  const start = 4 + headBytes;
  const cut = start + head.previewBytes;
  if (!Number.isSafeInteger(head.previewBytes) || head.previewBytes < 0 || cut > body.length || typeof head.keyHex !== "string") throw new Error("not a delivery");
  return { slip: head.slip, keyHex: head.keyHex, preview: body.slice(start, cut), sealed: body.slice(cut) };
}
