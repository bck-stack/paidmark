/**
 * Self-contained PCM WAV slicing and byte-exact reassembly for `v: 3`
 * deliveries.
 *
 * Each sample clip is a standalone playable `audio/wav` built from the file's
 * exact original RIFF prefix and an exact byte slice of its `data` chunk
 * aligned to `blockAlign`. After payment, `assembleWav` checks that every clip
 * shares the same header, concatenates the PCM slices, restores the original
 * RIFF and `data` sizes, and appends any trailing chunks from the last clip,
 * returning the original WAV file byte for byte.
 */
import { bytesEqual, concatBytes } from "./bytes.js";

const MAX_WAV_CLIPS = 20;
const MIN_WAV_CLIPS = 3;
const MAX_DELIVERY_BYTES = 8 * 1024 * 1024;
const TARGET_CLIP_SECS = 5;

export interface ParsedWav {
  readonly prefix: Uint8Array;
  readonly pcm: Uint8Array;
  readonly suffix: Uint8Array;
  readonly dataSizeOffset: number;
  readonly audioFormat: number;
  readonly channels: number;
  readonly sampleRate: number;
  readonly blockAlign: number;
  readonly bitsPerSample: number;
}

const fourcc = (b: Uint8Array, at: number): string =>
  String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);

export function isWav(bytes: Uint8Array): boolean {
  return bytes.length >= 44 && fourcc(bytes, 0) === "RIFF" && fourcc(bytes, 8) === "WAVE";
}

/** Parses an uncompressed PCM or IEEE-float RIFF/WAVE file, or returns null. */
export function parseWav(bytes: Uint8Array): ParsedWav | null {
  if (!isWav(bytes)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let blockAlign = 0;
  let bitsPerSample = 0;
  let hasFmt = false;
  let dataSizeOffset = -1;
  let dataOffset = -1;
  let dataLen = 0;

  while (pos + 8 <= bytes.length) {
    const id = fourcc(bytes, pos);
    const size = view.getUint32(pos + 4, true);
    const payloadStart = pos + 8;
    const payloadEnd = payloadStart + size;
    if (payloadEnd > bytes.length) return null;

    if (id === "fmt ") {
      if (size < 16) return null;
      audioFormat = view.getUint16(payloadStart, true);
      channels = view.getUint16(payloadStart + 2, true);
      sampleRate = view.getUint32(payloadStart + 4, true);
      blockAlign = view.getUint16(payloadStart + 12, true);
      bitsPerSample = view.getUint16(payloadStart + 14, true);
      // 1 = PCM, 3 = IEEE float
      if (
        (audioFormat !== 1 && audioFormat !== 3) ||
        channels < 1 ||
        channels > 16 ||
        sampleRate < 1000 ||
        sampleRate > 384_000 ||
        blockAlign < 1 ||
        ![8, 16, 24, 32].includes(bitsPerSample)
      ) {
        return null;
      }
      hasFmt = true;
    } else if (id === "data") {
      dataSizeOffset = pos + 4;
      dataOffset = payloadStart;
      dataLen = size;
      break;
    }
    pos = payloadEnd + (size & 1);
  }

  if (!hasFmt || dataOffset < 0 || dataLen === 0 || dataLen % blockAlign !== 0) return null;
  const prefix = bytes.subarray(0, dataOffset);
  const pcm = bytes.subarray(dataOffset, dataOffset + dataLen);
  const suffix = bytes.subarray(dataOffset + dataLen);
  return {
    prefix,
    pcm,
    suffix,
    dataSizeOffset,
    audioFormat,
    channels,
    sampleRate,
    blockAlign,
    bitsPerSample,
  };
}

function writeSizes(prefix: Uint8Array, dataSizeOffset: number, pcmLen: number, suffixLen: number): Uint8Array {
  const header = new Uint8Array(prefix);
  const view = new DataView(header.buffer);
  view.setUint32(4, header.length - 8 + pcmLen + suffixLen, true);
  view.setUint32(dataSizeOffset, pcmLen, true);
  return header;
}

/** A place in a recording; with steps under two seconds, tenths tell the parts apart. */
export function formatTime(secs: number, step: number): string {
  const tenths = Math.floor(secs * 10 + 1e-6);
  const s = Math.floor(tenths / 10);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}${step < 2 ? `.${tenths % 10}` : ""}`;
}

/** "0:05 to 0:10" for each of `n` clips; `at` gives the second at which clip `i` begins. */
export const clipLabels = (n: number, at: (i: number) => number, step: number): string[] =>
  Array.from({ length: n }, (_, i) => `${formatTime(at(i), step)} to ${formatTime(at(i + 1), step)}`);

export interface WavCutResult {
  grid: null;
  type: "audio/wav";
  labels: string[];
  parts: Uint8Array[];
  whole: true;
}

/**
 * Slices a PCM WAV into `3..20` standalone playable WAV clips covering every
 * frame of `data` without overlap or gap. Returns null if the file is not PCM
 * WAV, too short to slice into at least 3 clips, or larger than the delivery cap.
 */
export function cutWav(bytes: Uint8Array): WavCutResult | null {
  const parsed = parseWav(bytes);
  if (!parsed) return null;
  const totalFrames = parsed.pcm.length / parsed.blockAlign;
  if (totalFrames < MIN_WAV_CLIPS) return null;

  const durationSecs = totalFrames / parsed.sampleRate;
  const idealCount = Math.round(durationSecs / TARGET_CLIP_SECS);
  const clipCount = Math.max(MIN_WAV_CLIPS, Math.min(MAX_WAV_CLIPS, idealCount < MIN_WAV_CLIPS ? Math.min(MAX_WAV_CLIPS, Math.floor(totalFrames / 4) || MIN_WAV_CLIPS) : idealCount));
  if (clipCount > totalFrames) return null;

  const parts: Uint8Array[] = [];
  const labels: string[] = [];
  const stepSecs = durationSecs / clipCount;
  let totalBytes = 0;

  for (let i = 0; i < clipCount; i++) {
    const startFrame = Math.floor((i * totalFrames) / clipCount);
    const endFrame = Math.floor(((i + 1) * totalFrames) / clipCount);
    if (endFrame <= startFrame) return null;
    const pcmSlice = parsed.pcm.subarray(startFrame * parsed.blockAlign, endFrame * parsed.blockAlign);
    const tail = i === clipCount - 1 ? parsed.suffix : new Uint8Array(0);
    const header = writeSizes(parsed.prefix, parsed.dataSizeOffset, pcmSlice.length, tail.length);
    const clip = concatBytes(header, pcmSlice, tail);
    totalBytes += clip.length;
    if (totalBytes > MAX_DELIVERY_BYTES) return null;
    parts.push(clip);
    const t0 = startFrame / parsed.sampleRate;
    const t1 = endFrame / parsed.sampleRate;
    labels.push(`${formatTime(t0, stepSecs)} to ${formatTime(t1, stepSecs)}`);
  }

  return { grid: null, type: "audio/wav", labels, parts, whole: true };
}

/** Masks the two length fields in a WAV prefix so headers from different clips can be compared byte-for-byte. */
function normalizePrefix(prefix: Uint8Array, dataSizeOffset: number): Uint8Array {
  const copy = new Uint8Array(prefix);
  copy.fill(0, 4, 8);
  copy.fill(0, dataSizeOffset, dataSizeOffset + 4);
  return copy;
}

/**
 * Reassembles a `v: 3` WAV delivery from its standalone clips into the exact
 * original byte-for-byte WAV file. Throws if any clip has an invalid or
 * mismatched header.
 */
export function assembleWav(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 0) throw new Error("WAV delivery has no clips");
  const first = parseWav(parts[0]!);
  if (!first) throw new Error("first WAV clip has an invalid header");
  const expectedPrefix = normalizePrefix(first.prefix, first.dataSizeOffset);
  const pcms: Uint8Array[] = [];
  let suffix: Uint8Array = new Uint8Array(0);
  let totalPcm = 0;

  for (let i = 0; i < parts.length; i++) {
    const parsed = parseWav(parts[i]!);
    if (!parsed) throw new Error(`WAV clip ${i + 1} has an invalid header`);
    if (parsed.prefix.length !== first.prefix.length || parsed.dataSizeOffset !== first.dataSizeOffset) {
      throw new Error(`WAV clip ${i + 1} header does not match clip 1`);
    }
    if (!bytesEqual(normalizePrefix(parsed.prefix, parsed.dataSizeOffset), expectedPrefix)) {
      throw new Error(`WAV clip ${i + 1} format differs from clip 1`);
    }
    if (i < parts.length - 1 && parsed.suffix.length > 0) {
      throw new Error(`WAV clip ${i + 1} carries unexpected trailing bytes`);
    }
    if (i === parts.length - 1) suffix = parsed.suffix;
    pcms.push(parsed.pcm);
    totalPcm += parsed.pcm.length;
  }

  const header = writeSizes(first.prefix, first.dataSizeOffset, totalPcm, suffix.length);
  return concatBytes(header, ...pcms, suffix);
}
