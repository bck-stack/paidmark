/**
 * An MP3 is a row of frames, each with a header of its own. Cut between two
 * frames, every clip plays by itself, and the clips one after the other are
 * the file again, byte for byte.
 */
import { clipLabels } from "./wav.js";

const MIN_CLIPS = 3;
const MAX_CLIPS = 20;
const CLIP_SECS = 5;
/** Bytes that may stand before the first frame or after the last one, besides an ID3 tag. */
const MAX_LOOSE = 64 * 1024;

const RATES_1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const RATES_2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
/** By the version bits of the header: MPEG 2.5, none, MPEG 2, MPEG 1. */
const HERTZ = [[11_025, 12_000, 8_000], null, [22_050, 24_000, 16_000], [44_100, 48_000, 32_000]];

interface Frame {
  bytes: number;
  secs: number;
}

/** The Layer III frame that starts at `at`, or null. */
function frameAt(b: Uint8Array, at: number): Frame | null {
  if (at + 4 > b.length || b[at] !== 0xff || (b[at + 1]! & 0xe6) !== 0xe2) return null;
  const version = (b[at + 1]! >> 3) & 3;
  const hertz = HERTZ[version]?.[(b[at + 2]! >> 2) & 3];
  const kbit = (version === 3 ? RATES_1 : RATES_2)[b[at + 2]! >> 4];
  if (!hertz || !kbit) return null;
  const samples = version === 3 ? 1152 : 576;
  const bytes = Math.floor((samples * kbit * 125) / hertz) + ((b[at + 2]! >> 1) & 1);
  return { bytes, secs: samples / hertz };
}

const word = (b: Uint8Array, at: number, n: number): string => String.fromCharCode(...b.subarray(at, at + n));

/** Where the sound begins: after an ID3 tag, and after filling bytes. */
function firstFrame(b: Uint8Array): number {
  let at = 0;
  if (b.length > 10 && word(b, 0, 3) === "ID3") at = 10 + ((b[6]! << 21) | (b[7]! << 14) | (b[8]! << 7) | b[9]!);
  for (const end = at + MAX_LOOSE; at < b.length && at < end; at++) {
    const f = frameAt(b, at);
    if (f && frameAt(b, at + f.bytes)) return at;
  }
  return -1;
}

/** The start of every frame and the time it plays at. Null when these bytes are no MP3 from the first frame to the last. */
function framesOf(b: Uint8Array): { starts: number[]; secs: number } | null {
  let at = firstFrame(b);
  if (at < 0) return null;
  const starts: number[] = [];
  let secs = 0;
  for (let f = frameAt(b, at); f && at + f.bytes <= b.length; f = frameAt(b, at)) {
    starts.push(at);
    secs += f.secs;
    at += f.bytes;
  }
  return b.length - at <= MAX_LOOSE ? { starts, secs } : null;
}

export const isMp3 = (b: Uint8Array): boolean => framesOf(b) !== null;

/** Whether a clip is made of whole frames, so that it plays by itself and nothing else hides in it. */
export function isMp3Clip(b: Uint8Array, first: boolean, last: boolean): boolean {
  let at = first ? firstFrame(b) : 0;
  if (at < 0) return false;
  const start = at;
  for (let f = frameAt(b, at); f && at + f.bytes <= b.length; f = frameAt(b, at)) at += f.bytes;
  return at > start && (at === b.length || (last && b.length - at <= MAX_LOOSE));
}

export interface Mp3CutResult {
  grid: null;
  type: "audio/mpeg";
  labels: string[];
  parts: Uint8Array[];
  whole: true;
}

/** 3 to 20 clips that are the whole file, or null for anything but an MP3 of some length. */
export function cutMp3(b: Uint8Array): Mp3CutResult | null {
  const all = framesOf(b);
  if (!all) return null;
  const { starts, secs } = all;
  const wanted = Math.round(secs / CLIP_SECS);
  // Short clips for a short recording, so that five of them are not the whole.
  const n = Math.min(MAX_CLIPS, Math.max(wanted, 12), Math.floor(starts.length / 8));
  if (n < MIN_CLIPS) return null;
  const edge = (i: number) => Math.floor((i * starts.length) / n);
  const parts = Array.from({ length: n }, (_, i) => b.subarray(i ? starts[edge(i)]! : 0, i < n - 1 ? starts[edge(i + 1)]! : b.length));
  return { grid: null, type: "audio/mpeg", labels: clipLabels(n, (i) => (i * secs) / n, secs / n), parts, whole: true };
}

/**
 * A clip as a player should get it. The first frame of a file often holds no
 * sound but the length of the whole, which is wrong for a clip.
 */
export function playableMp3(b: Uint8Array): Uint8Array {
  const at = firstFrame(b);
  const f = at < 0 ? null : frameAt(b, at);
  if (!f) return b;
  const head = word(b, at, Math.min(f.bytes, 64));
  return b.subarray(/Xing|Info|VBRI/.test(head) ? at + f.bytes : at);
}
