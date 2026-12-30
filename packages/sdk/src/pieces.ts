/**
 * Samples that are pieces of the locked file itself. A page of a PDF or a clip
 * of a film needs only some of its bytes; the slip names the pieces of 4 KB
 * they lie in. Whoever opens them has these bytes at their places in the file
 * and nothing else, so what the page shows can come from nowhere but the file.
 */
import { movieClip, movieSpans, readMovie, type Movie, type Span } from "./mp4.js";
import type { CutSamples } from "./samples.js";

/** `PIECE_BYTES` of the contract. */
export const PIECE = 4096;

/** Numbers as runs: `[first, count, first, count, ...]`. */
export function runsOfPieces(pieces: Iterable<number>): number[] {
  const out: number[] = [];
  for (const p of [...new Set(pieces)].sort((a, b) => a - b)) {
    if (out.length && out.at(-2)! + out.at(-1)! === p) out[out.length - 1]!++;
    else out.push(p, 1);
  }
  return out;
}

export function piecesOfRuns(runs: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < runs.length; i += 2) for (let k = 0; k < runs[i + 1]!; k++) out.push(runs[i]! + k);
  return out;
}

export function piecesUnder(spans: Span[]): Set<number> {
  const out = new Set<number>();
  for (const { from, to } of spans) for (let p = Math.floor(from / PIECE); p * PIECE < to; p++) out.add(p);
  return out;
}

/** A file of which only some pieces are open. The others are zeros here. */
export interface PartOfFile {
  bytes: Uint8Array;
  open: Set<number>;
}

export const isOpen = (f: PartOfFile, spans: Span[]): boolean => [...piecesUnder(spans)].every((p) => f.open.has(p));

/** Clips of a film or of an MP4 recording. Null for a file that cannot be cut without encoding it again. */
export function cutMovie(file: Uint8Array): CutSamples | null {
  const m = readMovie(file);
  if (!m) return null;
  return { grid: null, type: m.type, labels: m.parts.map((p) => p.label), parts: [], pieces: m.parts.map((_, n) => runsOfPieces(piecesUnder(movieSpans(m, n)))) };
}

/**
 * Part `n` of a film, made of its open pieces. The index of the film is read
 * again here, and it has to name the same parts as the slip. The answer is a
 * text when something else was promised.
 */
export function movieSample(f: PartOfFile, labels: readonly string[], n: number): { bytes: Uint8Array; type: string; still: boolean } | string {
  const odd = `${labels[n] ?? `part ${n + 1}`} is not a part of the locked film`;
  let m: Movie | null = null;
  try {
    m = readMovie(f.bytes);
  } catch {
    // Zeros where the index should be.
  }
  if (!m || m.parts.length !== labels.length || m.parts[n]?.label !== labels[n] || !isOpen(f, movieSpans(m, n))) return odd;
  return { bytes: movieClip(f.bytes, m, n), type: m.type, still: m.parts[n]!.still };
}
