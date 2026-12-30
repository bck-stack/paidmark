/**
 * Samples of files that are no picture: real parts of the work, which the
 * client may open before paying. Everything here follows from the bytes of the
 * file alone, so whoever has the file can repeat it and compare.
 */
import { strFromU8, strToU8, unzipSync, type Unzipped } from "fflate";
import { PARCEL_MAX_FILE_BYTES, PARCEL_MAX_SAMPLES, PARCEL_MAX_SAMPLES_BYTES, type ParcelSamples } from "./parcel.js";
import { cutMp3 } from "./mp3.js";
import { cutMovie } from "./pieces.js";
import { cutWav, isWav } from "./wav.js";
import { isSafeZipEntryPath } from "./zip.js";

export type CutSamples = Omit<ParcelSamples, "sizes"> & { parts: Uint8Array[]; whole?: boolean };

const TARGET = 40;
/** A sample of a text has at least this many lines, or characters where the lines are long. */
const MIN_LINES = 12;
const MIN_CHARS = 600;
const MAX_FILES = 60;
/** What one file of an archive shows. */
const FILE_HEAD = 6_000;
/** An archive may not unpack to more than this. */
const MAX_UNPACKED = 64 * 1024 * 1024;

const TEXT_NAME = /\.(txt|md|csv|tsv|json|xml|html?|css|m?[jt]sx?|py|rs|go|java|kt|swift|c|h|cpp|cs|rb|php|sh|sql|ya?ml|toml|ini|svg|tex|srt|vtt|log)$/i;
const isZip = (b: Uint8Array) => b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4;

/** Text of the bytes, or null when they are something else. Keeps a leading BOM so parts reassemble byte for byte. */
function asText(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return text.includes("\u0000") ? null : text;
  } catch {
    return null;
  }
}

/** Blocks of whole lines, about as long as each other, that give the text back when put together. */
function cutText(text: string, unit: string, whole = false): CutSamples | null {
  const lines = text.split(/(?<=\n)/);
  const size = Math.max(MIN_CHARS, Math.ceil(text.length / TARGET));
  const parts: string[] = [];
  const labels: string[] = [];
  let block = "";
  let first = 1;
  lines.forEach((line, i) => {
    block += line;
    const enough = block.length >= size && (i + 1 - (first - 1) >= MIN_LINES || block.length >= size * 2);
    if (block && (enough || i === lines.length - 1)) {
      parts.push(block);
      labels.push(i + 1 === first ? `${unit} ${first}` : `${unit}s ${first} to ${i + 1}`);
      block = "";
      first = i + 2;
    }
  });
  // With one or two blocks a sample would be the work.
  return parts.length < 3 ? null : fit({ grid: null, type: "text/plain", labels, parts: parts.map((p) => strToU8(p)), ...(whole ? { whole: true } : {}) }, whole ? PARCEL_MAX_FILE_BYTES : PARCEL_MAX_SAMPLES_BYTES);
}

function fit(c: CutSamples, maxBytes = PARCEL_MAX_SAMPLES_BYTES): CutSamples | null {
  return c.parts.reduce((n, p) => n + p.length, 0) <= maxBytes && c.parts.every((p) => p.length > 0) ? c : null;
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };
const words = (xml: string) => xml.replace(/<[^>]*>/g, "").replace(/&(amp|lt|gt|quot|apos);/g, (e) => ENTITIES[e]!);

/** Text of a Word document: one line per paragraph. */
const wordText = (xml: string) => words(xml.replace(/<w:tab\/>/g, "\t").replace(/<w:br[^>]*>/g, "\n").replace(/<\/w:p>/g, "\n"));

const number = (name: string) => Number(/(\d+)\.xml$/.exec(name)?.[1] ?? 0);

/** Slides and sheets: one sample each. */
function officeParts(files: Unzipped, folder: RegExp, label: string, text: (xml: string) => string): CutSamples | null {
  const names = Object.keys(files).filter((n) => folder.test(n)).sort((a, b) => number(a) - number(b)).slice(0, MAX_FILES);
  const parts = names.map((n) => strToU8(text(strFromU8(files[n]!)).trim() || "(no text)"));
  return parts.length < 3 ? null : fit({ grid: null, type: "text/plain", labels: names.map((_, i) => `${label} ${i + 1}`), parts });
}

const size = (n: number) => (n < 1024 ? `${n} bytes` : n < 1_048_576 ? `${Math.round(n / 1024)} KB` : `${(n / 1_048_576).toFixed(1)} MB`);

/**
 * An archive: when it has 3 to 64 files with safe relative paths totaling up
 * to 8 MB, each inner file is its own `v: 3` part (`whole: true`) so the
 * client inspects real files and rebuilds the archive byte-for-byte per inner
 * file. Larger archives fall back to `v: 2` head snippets.
 */
function archiveParts(files: Unzipped): CutSamples | null {
  const names = Object.keys(files).filter((n) => !n.endsWith("/") && files[n]!.length > 0).sort();
  if (names.length < 3) return null;
  if (names.length <= PARCEL_MAX_SAMPLES && names.every(isSafeZipEntryPath)) {
    const rawParts = names.map((n) => files[n]!);
    const selfContained = fit(
      { grid: null, type: "application/octet-stream", labels: names, parts: rawParts, whole: true },
      PARCEL_MAX_FILE_BYTES,
    );
    if (selfContained) return selfContained;
  }
  const shown = names.slice(0, MAX_FILES);
  const parts = shown.map((n) => {
    const bytes = files[n]!;
    const head = bytes.subarray(0, FILE_HEAD);
    const text = asText(bytes);
    if (text !== null) return strToU8(text.slice(0, FILE_HEAD) + (text.length > FILE_HEAD ? "\n[the rest opens with the payment]" : ""));
    const hex = Array.from(head.subarray(0, 256), (b) => b.toString(16).padStart(2, "0"));
    const rows = Array.from({ length: Math.ceil(hex.length / 16) }, (_, i) => hex.slice(i * 16, i * 16 + 16).join(" "));
    return strToU8(`${size(bytes.length)}, no text. Its first bytes:\n${rows.join("\n")}`);
  });
  const labels = shown.map((n) => `${n.length > 60 ? `...${n.slice(-57)}` : n} (${size(files[n]!.length)})`);
  return fit({ grid: null, type: "text/plain", labels, parts });
}

/**
 * Samples of a PCM WAV, an MP3, an MP4 or MOV film, a ZIP archive, a text or program, or a Word,
 * PowerPoint or Excel document. Null for every other kind, and for a file too
 * short to be cut.
 */
export function cutFile(file: Uint8Array, name: string): CutSamples | null {
  if (isWav(file)) return cutWav(file);
  if (isZip(file)) {
    let files: Unzipped;
    let left = MAX_UNPACKED;
    try {
      files = unzipSync(file, { filter: (f) => (left -= f.originalSize) >= 0 });
    } catch {
      return null;
    }
    if (left < 0) return null;
    const document = files["word/document.xml"];
    if (document) return cutText(wordText(strFromU8(document)), "Paragraph");
    if (files["ppt/presentation.xml"]) return officeParts(files, /^ppt\/slides\/slide\d+\.xml$/, "Slide", (x) => words(x.replace(/<\/a:p>/g, "\n")));
    if (files["xl/workbook.xml"]) {
      const shared = [...strFromU8(files["xl/sharedStrings.xml"] ?? new Uint8Array()).matchAll(/<si>(.*?)<\/si>/gs)].map((m) => words(m[1]!));
      const cell = (type: string, value: string) => (type.includes('t="s"') ? (shared[Number(words(value))] ?? "") : words(value));
      const rows = Object.keys(files)
        .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
        .sort((a, b) => number(a) - number(b))
        .flatMap((n) => [...strFromU8(files[n]!).matchAll(/<row[^>]*>(.*?)<\/row>/gs)].map((r) => [...r[1]!.matchAll(/<c([^>]*)>(.*?)<\/c>/gs)].map((c) => cell(c[1]!, c[2]!)).join("\t")));
      return cutText(rows.map((r) => `${r}\n`).join(""), "Row");
    }
    return archiveParts(files);
  }
  const real = cutMovie(file) ?? cutMp3(file);
  if (real) return real;
  const text = TEXT_NAME.test(name) || file.length < 2_000_000 ? asText(file) : null;
  return text === null ? null : cutText(text, "Line", true);
}

/** Whether `samples` are what `cutFile` makes of this file; null when it is a kind it does not cut. */
export function sameSamples(file: Uint8Array, name: string, labels: string[], samples: Uint8Array[]): boolean | null {
  const own = cutFile(file, name);
  if (!own) return null;
  return own.labels.length === labels.length && own.parts.every((p, i) => own.labels[i] === labels[i] && p.length === samples[i]!.length && p.every((b, k) => b === samples[i]![k]));
}
