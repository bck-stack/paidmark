/**
 * A delivery that opens with the payment.
 *
 * The contractor's browser seals the finished file with a fresh key and writes
 * a slip that names every part by its SHA-256. The hash of the slip is what
 * `mark_milestone_delivered` puts on the ledger, so before the client decides,
 * the contractor is bound to one exact file, one preview and one key. The host
 * hands the key out only when the escrow contract says that the milestone was
 * paid. A picture can also be cut into squares, each named on the slip by its
 * own hash: the client opens a few of them before paying, and the contractor
 * fixed all of them before knowing which. Browser-safe: Web Crypto only.
 */
import { bytesToHex, concatBytes, hexToBytes } from "./bytes.js";

/** The largest file that travels with a delivery. */
export const PARCEL_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const PARCEL_MAX_PREVIEW_BYTES = 400_000;
/** All squares of one picture together. */
export const PARCEL_MAX_SQUARES_BYTES = 4 * 1024 * 1024;
export const PARCEL_MAX_SQUARES = 64;
/** How many squares a client may open before paying. */
export const PARCEL_FREE_SQUARES = 5;
const MAX_HEAD_BYTES = 12_000;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** A picture cut into `cols * rows` squares, numbered row by row. */
export interface SquareGrid {
  cols: number;
  rows: number;
  /** Size of the whole picture the squares were cut from, in pixels. */
  width: number;
  height: number;
  type: string;
  /** SHA-256 of every square. */
  hashes: string[];
}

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
  squares: SquareGrid | null;
  /** SHA-256 of the secret in the client's link; only its holder may see the preview and fetch the file. */
  link: string;
}

export interface Parcel {
  slip: ParcelSlip;
  keyHex: string;
  preview: Uint8Array;
  squares: Uint8Array[];
  sealed: Uint8Array;
}

const FIELDS = ["v", "escrow", "invoice", "milestone", "name", "type", "size", "file", "sealed", "key", "preview", "previewType", "squares", "link"] as const satisfies readonly (keyof ParcelSlip)[];
const PREVIEW_TYPES = new Set(["image/webp", "image/jpeg", "image/png"]);
const HASH = /^[0-9a-f]{64}$/;

const own = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b);

export async function sha256HexOf(bytes: Uint8Array): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", own(bytes))));
}

export const parcelLinkHash = (secret: string): Promise<string> => sha256HexOf(new TextEncoder().encode(secret));

/** The hash that goes on the ledger: SHA-256 of the slip's fields as JSON, in one fixed order. */
export function parcelHash(slip: ParcelSlip): Promise<string> {
  const g = slip.squares;
  const flat = { ...slip, squares: g && [g.cols, g.rows, g.width, g.height, g.type, ...g.hashes] };
  return sha256HexOf(new TextEncoder().encode(JSON.stringify(FIELDS.map((f) => [f, flat[f]]))));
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
  squares?: (Omit<SquareGrid, "hashes"> & { parts: Uint8Array[] }) | null;
  linkSecret: string;
  /** Repeats an earlier delivery of the same file. */
  keyHex?: string;
}): Promise<Parcel> {
  if (input.file.length === 0) throw new Error("this file is empty");
  if (input.file.length > PARCEL_MAX_FILE_BYTES) throw new Error(`this file has ${(input.file.length / 1_048_576).toFixed(1)} MB; up to ${PARCEL_MAX_FILE_BYTES / 1_048_576} MB can be delivered here`);
  const keyHex = input.keyHex ?? bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const sealed = await seal(input.file, keyHex);
  const preview = input.preview?.bytes ?? new Uint8Array();
  const cut = input.squares ?? null;
  const squares = cut?.parts ?? [];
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
    squares: cut && { cols: cut.cols, rows: cut.rows, width: cut.width, height: cut.height, type: cut.type, hashes: await Promise.all(squares.map(sha256HexOf)) },
    link: await parcelLinkHash(input.linkSecret),
  };
  return { slip, keyHex, preview, squares, sealed };
}

function gridProblem(g: SquareGrid | null): string | null {
  if (g === null) return null;
  const count = (n: unknown, max: number) => Number.isSafeInteger(n) && (n as number) >= 1 && (n as number) <= max;
  const right =
    typeof g === "object" && Object.keys(g).length === 6 && count(g.cols, PARCEL_MAX_SQUARES) && count(g.rows, PARCEL_MAX_SQUARES) && count(g.width, 10_000) && count(g.height, 10_000) &&
    PREVIEW_TYPES.has(g.type) && Array.isArray(g.hashes) && g.hashes.length <= PARCEL_MAX_SQUARES && g.hashes.length === g.cols * g.rows && g.hashes.every((h) => typeof h === "string" && HASH.test(h));
  return right ? null : "the delivery slip has wrong squares";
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
  return gridProblem(s.squares);
}

/** Where square `n` lies in its picture, in pixels. */
export function squareBox(g: Pick<SquareGrid, "cols" | "rows" | "width" | "height">, n: number): { x: number; y: number; w: number; h: number } {
  const edge = (i: number, count: number, size: number) => Math.round((i * size) / count);
  const [col, row] = [n % g.cols, Math.floor(n / g.cols)];
  const [x, y] = [edge(col, g.cols, g.width), edge(row, g.rows, g.height)];
  return { x, y, w: edge(col + 1, g.cols, g.width) - x, h: edge(row + 1, g.rows, g.height) - y };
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
  const hashes = slip.squares?.hashes ?? [];
  if (p.squares.length !== hashes.length || p.squares.reduce((n, s) => n + s.length, 0) > PARCEL_MAX_SQUARES_BYTES) return "the squares are not the ones on the slip";
  if ((await Promise.all(p.squares.map(sha256HexOf))).some((h, i) => h !== hashes[i])) return "the squares are not the ones on the slip";
  if ((await sha256HexOf(p.sealed)) !== slip.sealed) return "the sealed file is not the one on the slip";
  if (!HASH.test(p.keyHex) || (await sha256HexOf(hexToBytes(p.keyHex))) !== slip.key) return "the key is not the one on the slip";
  const file = await openSealed(p.sealed, p.keyHex).catch(() => null);
  if (!file) return "the key does not open the sealed file";
  return (await sha256HexOf(file)) === slip.file ? null : "the file inside is not the one on the slip";
}

/** One upload: the length of the head, the head as JSON, the preview, the squares, the sealed file. */
export function packParcel(p: Parcel): Uint8Array {
  const head = new TextEncoder().encode(JSON.stringify({ slip: p.slip, keyHex: p.keyHex, previewBytes: p.preview.length, squareBytes: p.squares.map((s) => s.length) }));
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, head.length);
  return concatBytes(length, head, p.preview, ...p.squares, p.sealed);
}

export function unpackParcel(body: Uint8Array): Parcel {
  const headBytes = body.length >= 4 ? new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0) : 0;
  if (headBytes === 0 || headBytes > MAX_HEAD_BYTES || body.length < 4 + headBytes) throw new Error("not a delivery");
  const head = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + headBytes))) as { slip: ParcelSlip; keyHex: string; previewBytes: number; squareBytes: number[] };
  const sizes = [head.previewBytes, ...(Array.isArray(head.squareBytes) ? head.squareBytes : [NaN])];
  if (typeof head.keyHex !== "string" || sizes.some((n) => !Number.isSafeInteger(n) || n < 0) || sizes.reduce((a, b) => a + b, 4 + headBytes) > body.length) throw new Error("not a delivery");
  let at = 4 + headBytes;
  const [preview, ...squares] = sizes.map((n) => body.slice(at, (at += n)));
  return { slip: head.slip, keyHex: head.keyHex, preview: preview!, squares, sealed: body.slice(at) };
}
