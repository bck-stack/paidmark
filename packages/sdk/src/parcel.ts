/**
 * A delivery that opens with the payment.
 *
 * The contractor's browser cuts the finished file into pieces of 4 KB and
 * seals each with a key of its own, derived from one file key. A Merkle tree
 * names every piece twice: as it travels, sealed, and as it opens. The escrow
 * contract keeps the root of that tree, the hash of the file key and the hash
 * of the slip, so before the client decides, the contractor is bound to every
 * byte of one file.
 *
 * Two things follow. The client can open a few samples of its own choice
 * before paying: the keys of those pieces show nothing about the others. And
 * after the key is out, one piece that opens to something else than promised
 * is enough for the contract to give the money back (`prove_bad_piece`), since
 * it can open that piece itself.
 *
 * Browser-safe: Web Crypto and plain JavaScript only.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { base64UrlEncode, bytesEqual, bytesToHex, concatBytes, hexToBytes } from "./bytes.js";
import { assemblePng, decodeSquare } from "./png.js";
import { isMp3Clip } from "./mp3.js";
import { piecesOfRuns, type PartOfFile } from "./pieces.js";
import { assembleWav, parseWav } from "./wav.js";
import { assembleZip, isSafeZipEntryPath } from "./zip.js";

/** `PIECE_BYTES` of the contract. */
export const PARCEL_PIECE_BYTES = 4096;
/** The largest file that travels with a delivery. */
export const PARCEL_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const PARCEL_MAX_PREVIEW_BYTES = 400_000;
/** All samples of one file together. */
export const PARCEL_MAX_SAMPLES_BYTES = 6 * 1024 * 1024;
export const PARCEL_MAX_SAMPLES = 64;
/** How many samples a client may open before paying. */
export const PARCEL_FREE_SAMPLES = 5;
/** The same for one delivery. Pages, clips and files can be few, so never more than half of them. */
export const freeSamples = (s: Pick<ParcelSamples, "grid" | "labels">): number =>
  s.grid ? PARCEL_FREE_SAMPLES : Math.min(PARCEL_FREE_SAMPLES, Math.max(1, Math.floor(s.labels.length / 2)));
const MAX_HEAD_BYTES = 64_000;
const MAX_LABEL = 80;
/** Two hashes per piece: sealed and open. */
const LEAF_BYTES = 64;

/** A picture cut into `cols * rows` squares, numbered row by row. */
export interface PictureGrid {
  cols: number;
  rows: number;
  /** Size of the whole picture the squares were cut from, in pixels. */
  width: number;
  height: number;
}

/** Real parts of the work which the client may open before paying. */
export interface ParcelSamples {
  /** Set when the samples are the squares of a picture. */
  grid: PictureGrid | null;
  /** Kind of every sample. */
  type: string;
  /** What each one is, such as "Page 3"; readable before it is opened. */
  labels: string[];
  sizes: number[];
  /** Only in a v4 slip, whose samples are pieces of the file itself: which ones, as runs `[first, count, ...]` for each sample. */
  pieces?: number[][];
}

/**
 * How the samples belong to the file. 2: they lie beside it. 3: they are cut
 * so that the file is made of them. 4: they are pieces of the file as it lies.
 */
export type ParcelVersion = 2 | 3 | 4;

export interface ParcelSlip {
  v: ParcelVersion;
  escrow: string;
  invoice: number;
  milestone: number;
  name: string;
  type: string;
  size: number;
  /** SHA-256 of the finished file. */
  file: string;
  /** SHA-256 of the key that opens it. */
  key: string;
  /** Root of the tree over all pieces. */
  pieces: string;
  /** Who has the key until the payment: this server, or only the studio's own device. */
  keyAt: "server" | "studio";
  /** SHA-256 and type of the marked preview, or null when the contractor gave none. */
  preview: string | null;
  previewType: string | null;
  samples: ParcelSamples | null;
  /** SHA-256 of the secret in the client's link; only its holder may see the preview and fetch the file. */
  link: string;
}

export interface Parcel {
  slip: ParcelSlip;
  /** Null when only the studio has it. */
  keyHex: string | null;
  preview: Uint8Array;
  /** 64 bytes for every piece: SHA-256 as sealed, SHA-256 as opened. */
  leaves: Uint8Array;
  /** The samples, then the file, all sealed; as long as both together. With `covered`, all of it under the second lock. */
  sealed: Uint8Array;
  covered?: boolean;
}

/** What `prove_bad_piece` takes. */
export interface BadPiece {
  piece: number;
  sealed: Uint8Array;
  plainHash: Uint8Array;
  path: Uint8Array[];
}

const FIELDS = ["v", "escrow", "invoice", "milestone", "name", "type", "size", "file", "key", "pieces", "keyAt", "preview", "previewType", "samples", "link"] as const satisfies readonly (keyof ParcelSlip)[];
const PREVIEW_TYPES = new Set(["image/webp", "image/jpeg", "image/png"]);
const SAMPLE_TYPES = new Set([...PREVIEW_TYPES, "text/plain", "audio/wav", "audio/mpeg", "application/octet-stream"]);
/** Kinds whose samples can be pieces of the file. */
const PIECE_TYPES = new Set(["application/pdf", "video/mp4", "audio/mp4"]);
const HASH = /^[0-9a-f]{64}$/;

export const sha256HexOf = async (bytes: Uint8Array): Promise<string> => bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))));

/** Secrets of links whose files this service cannot open begin like this. */
const PRIVATE = "p_";
/** What a covered file is longer than the sealed one: 12 bytes to begin with, 16 that prove nothing was changed. */
export const COVER_BYTES = 28;

/** A new secret for a client's link. */
export function newLinkSecret(): string {
  return `${PRIVATE}${base64UrlEncode(crypto.getRandomValues(new Uint8Array(18)))}`;
}

const fromLink = (use: string, secret: string): Promise<ArrayBuffer> => crypto.subtle.digest("SHA-256", new TextEncoder().encode(`paidmark-link-${use}|${secret}`));

/**
 * What a page shows the server to be let in. It comes from the link's secret,
 * but the secret does not come back from it, so the server never holds what
 * lifts the cover of the file.
 */
export const linkPass = async (secret: string): Promise<string> => (secret.startsWith(PRIVATE) ? base64UrlEncode(new Uint8Array(await fromLink("pass", secret))) : secret);

const coverKey = async (secret: string): Promise<CryptoKey> => crypto.subtle.importKey("raw", await fromLink("cover", secret), "AES-GCM", false, ["encrypt", "decrypt"]);

/**
 * Puts a second lock around the sealed file, whose key is in the client's link
 * alone. The server then holds the key of a file it cannot see, and the client
 * a file whose key it does not have. Left as it is when the server has to look
 * at samples beside the file, when the studio keeps the key anyway, and for
 * links from before.
 */
export async function coverParcel(p: Parcel, secret: string): Promise<Parcel> {
  if (!secret.startsWith(PRIVATE) || p.slip.keyAt === "studio" || (p.slip.v === 2 && p.slip.samples)) return p;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const covered = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await coverKey(secret), new Uint8Array(p.sealed));
  return { ...p, sealed: concatBytes(iv, new Uint8Array(covered)), covered: true };
}

/** Lifts the cover with the client's link. Null when it is another link or the bytes were changed. */
export async function uncover(bytes: Uint8Array, secret: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(bytes.subarray(0, 12)) }, await coverKey(secret), new Uint8Array(bytes.subarray(12))));
  } catch {
    return null;
  }
}

/** How long the sealed file of a slip is. */
export const sealedBytes = (slip: ParcelSlip): number => total(sectionsOf(slip));

export const parcelLinkHash = (secret: string): Promise<string> => sha256HexOf(new TextEncoder().encode(secret));

/** The hash that goes on the ledger: SHA-256 of the slip's fields as JSON, in one fixed order. */
export function parcelHash(slip: ParcelSlip): Promise<string> {
  const s = slip.samples;
  const flat = { ...slip, samples: s && [s.grid && [s.grid.cols, s.grid.rows, s.grid.width, s.grid.height], s.type, s.labels, s.sizes, ...(s.pieces ? [s.pieces] : [])] };
  return sha256HexOf(new TextEncoder().encode(JSON.stringify(FIELDS.map((f) => [f, flat[f]]))));
}

/* Pieces ---------------------------------------------------------------- */

const total = (sizes: number[]): number => sizes.reduce((a, b) => a + b, 0);
const piecesIn = (bytes: number): number => Math.ceil(bytes / PARCEL_PIECE_BYTES);
const sectionsOf = (slip: Pick<ParcelSlip, "samples" | "size"> & { v?: ParcelVersion }): number[] =>
  slip.v === 4 ? [slip.size] : slip.v === 3 ? (slip.samples?.sizes ?? []) : [...(slip.samples?.sizes ?? []), slip.size];

/** Where every piece lies. A sample and the file start with a new piece, so the key of one says nothing about its neighbour. */
export function pieceSpans(slip: Pick<ParcelSlip, "samples" | "size"> & { v?: ParcelVersion }): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  let at = 0;
  for (const size of sectionsOf(slip)) {
    for (const end = at + size; at < end; ) out.push({ from: at, to: (at = Math.min(end, at + PARCEL_PIECE_BYTES)) });
  }
  return out;
}

/** The numbers of the pieces that make sample `n`, and where each lies. */
export function samplePieces(slip: Pick<ParcelSlip, "samples" | "size"> & { v?: ParcelVersion }, n: number): { piece: number; from: number; to: number }[] {
  const s = slip.samples;
  if (!s || !(n in s.sizes)) throw new Error("this delivery has no such sample");
  const spans = pieceSpans(slip);
  const first = s.sizes.slice(0, n).reduce((sum, size) => sum + piecesIn(size), 0);
  const pieces = slip.v === 4 ? piecesOfRuns(s.pieces![n]!) : Array.from({ length: piecesIn(s.sizes[n]!) }, (_, i) => first + i);
  return pieces.map((piece) => ({ piece, ...spans[piece]! }));
}

/** The pieces of sample `n`, one after the other, as they lie in the sealed delivery. */
export const sealedSample = (slip: ParcelSlip, sealed: Uint8Array, n: number): Uint8Array => concatBytes(...samplePieces(slip, n).map(({ from, to }) => sealed.subarray(from, to)));

const numbered = (key: Uint8Array, n: number): Uint8Array => {
  const b = new Uint8Array(36);
  b.set(key);
  new DataView(b.buffer).setUint32(32, n);
  return sha256(b);
};

export const pieceKey = (fileKey: Uint8Array, piece: number): Uint8Array => numbered(fileKey, piece);

/** Seals or opens one piece: block `n` of 32 bytes is hidden with `sha256(piece key || n)`. */
export function turnPiece(key: Uint8Array, piece: Uint8Array): Uint8Array {
  const out = new Uint8Array(piece);
  const b = new Uint8Array(36);
  b.set(key);
  const v = new DataView(b.buffer);
  for (let n = 0; n * 32 < out.length; n++) {
    v.setUint32(32, n);
    const mask = sha256(b);
    for (let i = n * 32, end = Math.min(i + 32, out.length); i < end; i++) out[i]! ^= mask[i & 31]!;
  }
  return out;
}

/** The levels of the tree, from the leaves up. Free places at the end are 32 zero bytes. */
function levelsOf(leaves: Uint8Array): Uint8Array[][] {
  const count = leaves.length / LEAF_BYTES;
  let level: Uint8Array[] = [];
  const leaf = new Uint8Array(5 + LEAF_BYTES);
  const v = new DataView(leaf.buffer);
  for (let i = 0; i < count; i++) {
    v.setUint32(1, i);
    leaf.set(leaves.subarray(i * LEAF_BYTES, (i + 1) * LEAF_BYTES), 5);
    level.push(sha256(leaf));
  }
  while (level.length & (level.length - 1)) level.push(new Uint8Array(32));
  const out = [level];
  const node = new Uint8Array(65).fill(1, 0, 1);
  while (level.length > 1) {
    const up: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      node.set(level[i]!, 1);
      node.set(level[i + 1]!, 33);
      up.push(sha256(node));
    }
    out.push((level = up));
  }
  return out;
}

export const piecesRoot = (leaves: Uint8Array): string => bytesToHex(levelsOf(leaves).at(-1)![0]!);

const leafHalf = (leaves: Uint8Array, piece: number, half: 0 | 1): Uint8Array => leaves.subarray(piece * LEAF_BYTES + half * 32, piece * LEAF_BYTES + half * 32 + 32);

/** Whether `leaves` are the ones the ledger names. */
export function leavesProblem(slip: ParcelSlip, leaves: Uint8Array): string | null {
  if (leaves.length !== pieceSpans(slip).length * LEAF_BYTES) return "the list of pieces has a wrong length";
  return piecesRoot(leaves) === slip.pieces ? null : "the list of pieces is not the one on the ledger";
}

/** Runs `check` over all pieces with a short break now and then, so a page stays alive. The first bad piece, or null. */
async function eachPiece(count: number, check: (piece: number) => boolean, progress?: (done: number, of: number) => void): Promise<number | null> {
  let since = Date.now();
  for (let i = 0; i < count; i++) {
    if (!check(i)) return i;
    if (Date.now() - since > 40) {
      progress?.(i + 1, count);
      await new Promise((r) => setTimeout(r, 0));
      since = Date.now();
    }
  }
  progress?.(count, count);
  return null;
}

/** The first piece that did not arrive as the contractor sealed it, or null. Needs no key. */
export function brokenPiece(slip: ParcelSlip, leaves: Uint8Array, sealed: Uint8Array): Promise<number | null> {
  const spans = pieceSpans(slip);
  return eachPiece(spans.length, (i) => bytesEqual(sha256(sealed.subarray(spans[i]!.from, spans[i]!.to)), leafHalf(leaves, i, 0)));
}

/** The file that the parts of a v3 delivery make together. Throws when they do not fit each other. */
export function assembleParts(s: Pick<ParcelSamples, "grid" | "type" | "labels">, parts: Uint8Array[]): Uint8Array {
  if (s.grid) return assemblePng(s.grid, parts);
  if (s.type === "audio/wav") return assembleWav(parts);
  return s.type === "application/octet-stream" ? assembleZip(s.labels, parts) : concatBytes(...parts);
}

/** Why part `n` of a v3 delivery cannot be a part of the promised file, or null. What passes looks on a screen as it is used after the payment. */
export function partProblem(slip: ParcelSlip, n: number, part: Uint8Array): string | null {
  const s = slip.samples;
  if (slip.v !== 3 || !s) return null;
  if (s.grid) {
    const { w, h } = squareBox(s.grid, n);
    try {
      decodeSquare(part, w, h);
      return null;
    } catch {
      return `square ${n + 1} is not a plain picture of the promised size`;
    }
  }
  if (s.type === "audio/mpeg") return isMp3Clip(part, n === 0, n === s.sizes.length - 1) ? null : `clip ${n + 1} is not a plain part of the promised sound`;
  if (s.type !== "audio/wav") return null;
  const clip = parseWav(part);
  return clip && (clip.suffix.length === 0 || n === s.sizes.length - 1) ? null : `clip ${n + 1} is not a plain part of the promised sound`;
}

/** What the contract needs to open piece `piece` of a delivery itself, whether it is bad or not. */
export function pieceProof({ slip, leaves, sealed }: Pick<Parcel, "slip" | "leaves" | "sealed">, piece: number): BadPiece {
  const { from, to } = pieceSpans(slip)[piece]!;
  const path = levelsOf(leaves)
    .slice(0, -1)
    .map((level, up) => level[(piece >> up) ^ 1]!);
  return { piece, sealed: sealed.slice(from, to), plainHash: leafHalf(leaves, piece, 1).slice(), path };
}

/**
 * Opens every piece of a delivery that arrived as sealed. `bad` is what the
 * contract needs to give the money back when a piece is not what the leaf promises.
 */
export async function openPieces(slip: ParcelSlip, leaves: Uint8Array, sealed: Uint8Array, keyHex: string, progress?: (done: number, of: number) => void): Promise<{ sections: Uint8Array[]; bad: null } | { bad: BadPiece }> {
  const spans = pieceSpans(slip);
  const key = hexToBytes(keyHex);
  if (bytesToHex(sha256(key)) !== slip.key) throw new Error("this is not the key of this file");
  const open = new Uint8Array(sealed.length);
  const wrong = await eachPiece(
    spans.length,
    (i) => {
      const { from, to } = spans[i]!;
      const plain = turnPiece(pieceKey(key, i), sealed.subarray(from, to));
      open.set(plain, from);
      return bytesEqual(sha256(plain), leafHalf(leaves, i, 1));
    },
    progress,
  );
  if (wrong !== null) return { bad: pieceProof({ slip, leaves, sealed }, wrong) };
  let at = 0;
  return { sections: sectionsOf(slip).map((size) => open.slice(at, (at += size))), bad: null };
}

/**
 * Opens a delivery and gives the finished file. `loose` says that the parts of
 * a v3 delivery did not fit together: `file` is then a ZIP with all of them, so
 * whoever paid has everything that was in the delivery.
 */
export async function openParcel(slip: ParcelSlip, leaves: Uint8Array, sealed: Uint8Array, keyHex: string, progress?: (done: number, of: number) => void): Promise<{ file: Uint8Array; samples: Uint8Array[]; loose: boolean; bad: null } | { bad: BadPiece }> {
  const o = await openPieces(slip, leaves, sealed, keyHex, progress);
  if (o.bad) return o;
  const parts = o.sections;
  if (slip.v !== 3) return { file: parts.pop()!, samples: parts, loose: false, bad: null };
  const s = slip.samples!;
  try {
    return { file: assembleParts(s, parts), samples: parts, loose: false, bad: null };
  } catch {
    const end = s.grid ? ".png" : s.type === "audio/wav" ? ".wav" : s.type === "audio/mpeg" ? ".mp3" : "";
    return { file: assembleZip(parts.map((_, n) => `part-${String(n + 1).padStart(2, "0")}${end}`), parts), samples: parts, loose: true, bad: null };
  }
}

/** The keys of one sample. They open its pieces and no others. */
export function sampleKeys(slip: ParcelSlip, keyHex: string, n: number): string[] {
  const key = hexToBytes(keyHex);
  return samplePieces(slip, n).map(({ piece }) => bytesToHex(pieceKey(key, piece)));
}

/** Opens one sample with its keys and compares it with what the ledger names. Null when it is something else. */
export function openSample(slip: ParcelSlip, leaves: Uint8Array, n: number, sealedPart: Uint8Array, keys: string[]): Uint8Array | null {
  const pieces = samplePieces(slip, n);
  if (sealedPart.length !== slip.samples!.sizes[n] || keys.length !== pieces.length || keys.some((k) => !HASH.test(k))) return null;
  const parts: Uint8Array[] = [];
  let at = 0;
  for (const [i, { piece, from, to }] of pieces.entries()) {
    const sealed = sealedPart.subarray(at, (at += to - from));
    const plain = turnPiece(hexToBytes(keys[i]!), sealed);
    if (!bytesEqual(sha256(sealed), leafHalf(leaves, piece, 0)) || !bytesEqual(sha256(plain), leafHalf(leaves, piece, 1))) return null;
    parts.push(plain);
  }
  return concatBytes(...parts);
}

/** The opened pieces of a v4 sample at their places in the file. */
export function placeSample(slip: ParcelSlip, n: number, opened: Uint8Array): PartOfFile {
  const bytes = new Uint8Array(slip.size);
  const open = new Set<number>();
  let at = 0;
  for (const { piece, from, to } of samplePieces(slip, n)) {
    bytes.set(opened.subarray(at, (at += to - from)), from);
    open.add(piece);
  }
  return { bytes, open };
}

/* Making and checking --------------------------------------------------- */

const tooMuch = (bytes: number) => new Error(`this file has ${(bytes / 1_048_576).toFixed(1)} MB; up to ${PARCEL_MAX_FILE_BYTES / 1_048_576} MB can be delivered here`);

/** What the parts of a v3 delivery become; null keeps the type of the file. */
const WHOLE_TYPE: Record<string, string | null> = { "image/png": "image/png", "text/plain": null, "audio/wav": "audio/wav", "audio/mpeg": "audio/mpeg", "application/octet-stream": "application/zip" };

export async function makeParcel(input: {
  escrow: string;
  invoice: number;
  milestone: number;
  name: string;
  type: string;
  file: Uint8Array;
  preview?: { bytes: Uint8Array; type: string } | null;
  samples?: (Omit<ParcelSamples, "sizes"> & { parts: Uint8Array[]; whole?: boolean }) | null;
  /** What `assembleParts` made of these parts before, for a picture that is sealed many times. */
  assembled?: Uint8Array;
  linkSecret: string;
  keyAt?: ParcelSlip["keyAt"];
  /** Repeats an earlier delivery of the same file. */
  keyHex?: string;
  /** For the demo's dishonest studio: this piece opens to something else than its leaf says. */
  spoil?: number;
  /** Explicitly choose slip version; defaults to 4 when the samples name pieces of the file, to 3 when `samples.whole` is true, else 2. */
  v?: ParcelVersion;
}): Promise<Parcel & { keyHex: string }> {
  const cut = input.samples?.labels.length ? input.samples : null;
  const v: ParcelVersion = input.v ?? (cut?.pieces ? 4 : cut?.whole ? 3 : 2);
  const keyHex = input.keyHex ?? bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const key = hexToBytes(keyHex);
  const samples: ParcelSamples | null = cut && { grid: cut.grid, type: cut.type, labels: cut.labels.map((l) => l.slice(0, MAX_LABEL)), sizes: v === 4 ? cut.pieces!.map((runs) => piecesOfRuns(runs).reduce((sum, p) => sum + Math.min(PARCEL_PIECE_BYTES, input.file.length - p * PARCEL_PIECE_BYTES), 0)) : cut.parts.map((p) => p.length), ...(v === 4 ? { pieces: cut.pieces! } : {}) };
  let deliverable: Uint8Array;
  let open: Uint8Array;
  let fileType = input.type.slice(0, 100) || "application/octet-stream";
  if (v === 3) {
    if (!cut || !samples) throw new Error("a v3 delivery requires parts");
    const partsTotal = total(samples.sizes);
    if (partsTotal === 0) throw new Error("this file is empty");
    if (partsTotal > PARCEL_MAX_FILE_BYTES) throw tooMuch(partsTotal);
    if (cut.grid ? cut.type !== "image/png" : cut.type === "image/png" || !(cut.type in WHOLE_TYPE)) throw new Error("these parts do not make a whole file");
    deliverable = input.assembled ?? assembleParts(samples, cut.parts);
    if (deliverable.length > PARCEL_MAX_FILE_BYTES) throw tooMuch(deliverable.length);
    fileType = WHOLE_TYPE[cut.type] ?? fileType;
    open = concatBytes(...cut.parts);
  } else {
    if (input.file.length === 0) throw new Error("this file is empty");
    if (input.file.length > PARCEL_MAX_FILE_BYTES) throw tooMuch(input.file.length);
    deliverable = input.file;
    open = v === 4 ? input.file : concatBytes(...(cut?.parts ?? []), input.file);
  }
  const spans = pieceSpans({ v, samples, size: deliverable.length });
  const sealed = new Uint8Array(open.length);
  const leaves = new Uint8Array(spans.length * LEAF_BYTES);
  await eachPiece(spans.length, (i) => {
    const { from, to } = spans[i]!;
    const plain = open.subarray(from, to);
    const shut = turnPiece(pieceKey(key, i), plain);
    if (i === input.spoil) shut[0]! ^= 1;
    sealed.set(shut, from);
    leaves.set(sha256(shut), i * LEAF_BYTES);
    leaves.set(sha256(plain), i * LEAF_BYTES + 32);
    return true;
  });
  const preview = input.preview?.bytes ?? new Uint8Array();
  const slip: ParcelSlip = {
    v,
    escrow: input.escrow,
    invoice: input.invoice,
    milestone: input.milestone,
    name: input.name.slice(0, 120) || "file",
    type: fileType,
    size: deliverable.length,
    file: await sha256HexOf(deliverable),
    key: await sha256HexOf(key),
    pieces: piecesRoot(leaves),
    keyAt: input.keyAt ?? "server",
    preview: input.preview ? await sha256HexOf(preview) : null,
    previewType: input.preview?.type ?? null,
    samples,
    link: await parcelLinkHash(await linkPass(input.linkSecret)),
  };
  return { slip, keyHex, preview, leaves, sealed };
}

const count = (n: unknown, max: number) => Number.isSafeInteger(n) && (n as number) >= 1 && (n as number) <= max;

/** Whether every sample names pieces of the file in rising order, and its size is theirs. */
function piecesRight(s: ParcelSamples, fileSize: number): boolean {
  const all = piecesIn(fileSize);
  const bytes = (p: number) => Math.min(PARCEL_PIECE_BYTES, fileSize - p * PARCEL_PIECE_BYTES);
  return (
    Array.isArray(s.pieces) && s.pieces.length === s.sizes.length &&
    s.pieces.every((runs, n) => {
      if (!Array.isArray(runs) || runs.length === 0 || runs.length % 2 || !runs.every((x) => Number.isSafeInteger(x) && x >= 0 && x <= all)) return false;
      let end = 0;
      let size = 0;
      for (let i = 0; i < runs.length; i += 2) {
        const [first, len] = [runs[i]!, runs[i + 1]!];
        if (first < end || len < 1 || first + len > all) return false;
        end = first + len;
        size += len * PARCEL_PIECE_BYTES - (end === all ? PARCEL_PIECE_BYTES - bytes(all - 1) : 0);
      }
      return size === s.sizes[n];
    })
  );
}

function samplesProblem(s: ParcelSamples | null, v: ParcelVersion, fileSize: number, fileType: string): string | null {
  if (s === null) return v === 2 ? null : "the delivery slip has wrong samples";
  if (v === 4) {
    const plain = typeof s === "object" && Object.keys(s).length === 5 && s.grid === null && PIECE_TYPES.has(s.type) && Array.isArray(s.sizes) && Array.isArray(s.labels) && count(s.sizes.length, PARCEL_MAX_SAMPLES) && s.labels.length === s.sizes.length && s.labels.every((l) => typeof l === "string" && l.length <= MAX_LABEL);
    return plain && piecesRight(s, fileSize) ? null : "the delivery slip has wrong samples";
  }
  const maxBytes = v === 3 ? PARCEL_MAX_FILE_BYTES : PARCEL_MAX_SAMPLES_BYTES;
  const right =
    typeof s === "object" && Object.keys(s).length === 4 && SAMPLE_TYPES.has(s.type) && Array.isArray(s.sizes) && Array.isArray(s.labels) && count(s.sizes.length, PARCEL_MAX_SAMPLES) && s.labels.length === s.sizes.length &&
    s.sizes.every((n) => count(n, maxBytes)) && total(s.sizes) <= maxBytes && s.labels.every((l) => typeof l === "string" && l.length <= MAX_LABEL);
  const g = right ? s.grid : null;
  const gridRight = g === null || (typeof g === "object" && Object.keys(g).length === 4 && count(g.cols, PARCEL_MAX_SAMPLES) && count(g.rows, PARCEL_MAX_SAMPLES) && count(g.width, 20_000) && count(g.height, 20_000) && g.cols * g.rows === s.sizes.length && PREVIEW_TYPES.has(s.type));
  if (!right || !gridRight) return "the delivery slip has wrong samples";
  if (v === 3) {
    if (g !== null) return s.type === "image/png" && fileType === "image/png" ? null : "the delivery slip has wrong samples";
    if (s.type === "text/plain") return total(s.sizes) === fileSize ? null : "the delivery slip has wrong samples";
    if (s.type === "audio/mpeg") return fileType === "audio/mpeg" && total(s.sizes) === fileSize ? null : "the delivery slip has wrong samples";
    if (s.type === "audio/wav") return fileType === "audio/wav" && total(s.sizes) >= fileSize ? null : "the delivery slip has wrong samples";
    if (s.type === "application/octet-stream") {
      const unique = new Set(s.labels);
      return fileType === "application/zip" && unique.size === s.labels.length && s.labels.every(isSafeZipEntryPath)
        ? null
        : "the delivery slip has wrong samples";
    }
    return "the delivery slip has wrong samples";
  }
  return null;
}

/** Why `value` is not a slip, or null. */
export function slipProblem(value: unknown): string | null {
  const s = value as ParcelSlip | null;
  if (!s || typeof s !== "object" || ![2, 3, 4].includes(s.v)) return "the delivery slip has an unknown version";
  if (Object.keys(s).length !== FIELDS.length || FIELDS.some((f) => !(f in s))) return "the delivery slip has missing or extra fields";
  if (typeof s.escrow !== "string" || !Number.isSafeInteger(s.invoice) || !Number.isSafeInteger(s.milestone) || !count(s.size, PARCEL_MAX_FILE_BYTES) || !["server", "studio"].includes(s.keyAt)) return "the delivery slip has a wrong field";
  if (typeof s.name !== "string" || !s.name || s.name.length > 120 || typeof s.type !== "string" || s.type.length > 100) return "the delivery slip has a wrong file name or type";
  if ([s.file, s.key, s.pieces, s.link].some((h) => typeof h !== "string" || !HASH.test(h))) return "the delivery slip has a wrong hash";
  if (s.preview === null ? s.previewType !== null : !HASH.test(s.preview) || !PREVIEW_TYPES.has(s.previewType ?? "")) return "the delivery slip has a wrong preview";
  return samplesProblem(s.samples, s.v, s.size, s.type);
}

/** Where square `n` lies in its picture, in pixels. */
export function squareBox(g: PictureGrid, n: number): { x: number; y: number; w: number; h: number } {
  const edge = (i: number, of: number, size: number) => Math.round((i * size) / of);
  const [col, row] = [n % g.cols, Math.floor(n / g.cols)];
  const [x, y] = [edge(col, g.cols, g.width), edge(row, g.rows, g.height)];
  return { x, y, w: edge(col + 1, g.cols, g.width) - x, h: edge(row + 1, g.rows, g.height) - y };
}

/** The three hashes the escrow keeps about a locked delivery. */
export interface OnLedger {
  fileHash: string | null;
  keyHash: string | null;
  piecesRoot: string | null;
}

/** Whether a slip is the one the ledger names. */
export async function slipLedgerProblem(slip: ParcelSlip, ledger: OnLedger): Promise<string | null> {
  const wrong = slipProblem(slip);
  if (wrong) return wrong;
  if ((await parcelHash(slip)) !== ledger.fileHash) return "this is not the delivery whose hash is on the ledger";
  if (slip.key !== ledger.keyHash) return "the contract waits for another key than the one of this file";
  return slip.pieces === ledger.piecesRoot ? null : "the contract names other pieces than the ones of this file";
}

/**
 * Checks a whole parcel against the ledger. With its key it is opened once as
 * well. `opened` is what came out, so nobody has to open it twice.
 */
export async function checkParcel(p: Parcel, ledger: OnLedger): Promise<{ problem: string } | { problem: null; opened: { file: Uint8Array | null; samples: Uint8Array[] } | null }> {
  const { slip } = p;
  const no = (problem: string) => ({ problem });
  const wrong = await slipLedgerProblem(slip, ledger);
  if (wrong) return no(wrong);
  if (p.covered && (slip.keyAt === "studio" || (slip.v === 2 && slip.samples))) return no("samples beside the file have to be compared with it, so it cannot be covered");
  if (p.sealed.length !== sealedBytes(slip) + (p.covered ? COVER_BYTES : 0) || p.preview.length > PARCEL_MAX_PREVIEW_BYTES) return no("a part of the delivery has a wrong size");
  if (slip.preview === null ? p.preview.length > 0 : (await sha256HexOf(p.preview)) !== slip.preview) return no("the preview is not the one on the slip");
  const list = leavesProblem(slip, p.leaves);
  if (list) return no(list);
  if (!p.covered && (await brokenPiece(slip, p.leaves, p.sealed)) !== null) return no("a sealed piece is not the one on the slip");
  if (slip.keyAt === "studio") return p.keyHex === null ? { problem: null, opened: null } : no("the slip says that only the studio has the key");
  if (p.keyHex === null || !HASH.test(p.keyHex) || (await sha256HexOf(hexToBytes(p.keyHex))) !== slip.key) return no("the key is not the one on the slip");
  // Only the client can lift the cover. Its device compares every piece before the approval.
  if (p.covered) return { problem: null, opened: null };
  const o = await openPieces(slip, p.leaves, p.sealed, p.keyHex);
  if (o.bad) return no(`piece ${o.bad.piece + 1} does not open to what the slip promises`);
  const parts = o.sections;
  if (slip.v === 3 && slip.samples!.grid) {
    // The squares are the delivery. The client's device puts them together, so here each one is only looked at.
    for (const [n, part] of parts.entries()) {
      const odd = partProblem(slip, n, part);
      if (odd) return no(odd);
      await new Promise((r) => setTimeout(r, 0));
    }
    return { problem: null, opened: { file: null, samples: parts } };
  }
  if (slip.v === 3) {
    const odd = parts.map((part, n) => partProblem(slip, n, part)).find(Boolean);
    if (odd) return no(odd);
  }
  let file: Uint8Array;
  try {
    file = slip.v === 3 ? assembleParts(slip.samples!, parts) : parts.pop()!;
  } catch {
    return no("the parts of this delivery do not make one file");
  }
  return (await sha256HexOf(file)) === slip.file ? { problem: null, opened: { file, samples: parts } } : no("the file inside is not the one on the slip");
}

/** One upload: the length of the head, the head as JSON, the preview, the leaves, the sealed pieces. */
export function packParcel(p: Parcel): Uint8Array {
  const head = new TextEncoder().encode(JSON.stringify({ slip: p.slip, keyHex: p.slip.keyAt === "studio" ? null : p.keyHex, previewBytes: p.preview.length, leavesBytes: p.leaves.length, ...(p.covered ? { covered: true } : {}) }));
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, head.length);
  return concatBytes(length, head, p.preview, p.leaves, p.sealed);
}

export function unpackParcel(body: Uint8Array): Parcel {
  const headBytes = body.length >= 4 ? new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0) : 0;
  if (headBytes === 0 || headBytes > MAX_HEAD_BYTES || body.length < 4 + headBytes) throw new Error("not a delivery");
  const head = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + headBytes))) as { slip: ParcelSlip; keyHex: string | null; previewBytes: number; leavesBytes: number; covered?: boolean };
  const sizes = [head.previewBytes, head.leavesBytes];
  if ((head.keyHex !== null && typeof head.keyHex !== "string") || sizes.some((n) => !Number.isSafeInteger(n) || n < 0) || total(sizes) + 4 + headBytes > body.length) throw new Error("not a delivery");
  let at = 4 + headBytes;
  const [preview, leaves] = sizes.map((n) => body.slice(at, (at += n)));
  return { slip: head.slip, keyHex: head.keyHex, preview: preview!, leaves: leaves!, sealed: body.slice(at), ...(head.covered === true ? { covered: true } : {}) };
}
