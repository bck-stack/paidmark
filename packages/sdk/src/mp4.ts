/**
 * Clips and stills of an MP4 or MOV film, made of the film's own bytes.
 *
 * The index of such a file (`moov`) says where every picture and every bit of
 * sound lies. From the index alone follows which bytes one clip needs, so the
 * studio's browser and the client's browser come to the same list. A clip is
 * those bytes behind a small index of their own: nothing is encoded again.
 */
import { concatBytes } from "./bytes.js";
import { formatTime } from "./wav.js";

const CLIP_SECS = 5;
const MAX_PARTS = 20;
/** With fewer clips than this, five of them would be too much of the film. */
const MIN_CLIPS = 8;
const MIN_PARTS = 3;
const MAX_SAMPLES = 1_000_000;

export interface Span {
  from: number;
  to: number;
}

interface Box extends Span {
  type: string;
  /** Where its content starts. */
  body: number;
}

interface Track {
  kind: "vide" | "soun";
  scale: number;
  tkhd: Box;
  mdhd: Box;
  /** Boxes that go into every clip as they are. */
  hdlr: Box;
  media: Box[];
  stsd: Box;
  offsets: number[];
  sizes: number[];
  /** Decoding time of every sample, and one more: the end. */
  times: number[];
  shift: number[] | null;
  keys: number[] | null;
}

export interface MoviePart {
  label: string;
  still: boolean;
  /** Samples `from` to `to` of each track that takes part. */
  take: { track: number; from: number; to: number }[];
}

export interface Movie {
  type: "video/mp4" | "audio/mp4";
  parts: MoviePart[];
  /** Everything the index consists of; each part needs it. */
  index: Span[];
  tracks: Track[];
  mvhd: Box;
}

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const name = (b: Uint8Array, at: number) => String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);

function boxesIn(b: Uint8Array, from: number, to: number): Box[] | null {
  const v = view(b);
  const out: Box[] = [];
  for (let at = from; at < to; ) {
    // Some QuickTime files end a list with four zero bytes.
    if (at + 8 > to) return to - at === 4 && v.getUint32(at) === 0 ? out : null;
    let size = v.getUint32(at);
    let body = at + 8;
    if (size === 1) {
      if (at + 16 > to) return null;
      size = v.getUint32(at + 8) * 2 ** 32 + v.getUint32(at + 12);
      body = at + 16;
    } else if (size === 0) size = to - at;
    if (at + size > to || body > at + size) return null;
    out.push({ type: name(b, at + 4), from: at, to: at + size, body });
    at += size;
  }
  return out;
}

const only = (boxes: Box[], type: string): Box | null => {
  const found = boxes.filter((x) => x.type === type);
  return found.length === 1 ? found[0]! : null;
};

/** Rows of `width` numbers in a table box, after its version and an optional number of bytes. */
function table(b: Uint8Array, box: Box, width: number, bytes = 4): number[][] | null {
  const v = view(b);
  if (box.body + 8 > box.to) return null;
  const n = v.getUint32(box.body + 4);
  if (n > MAX_SAMPLES || box.body + 8 + n * width * bytes > box.to) return null;
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: width }, (_, k) => {
      const at = box.body + 8 + (i * width + k) * bytes;
      return bytes === 8 ? v.getUint32(at) * 2 ** 32 + v.getUint32(at + 4) : v.getUint32(at);
    }),
  );
}

function trackOf(b: Uint8Array, trak: Box, end: number): Track | null {
  const v = view(b);
  const inTrak = boxesIn(b, trak.body, trak.to);
  const tkhd = inTrak && only(inTrak, "tkhd");
  const mdia = inTrak && only(inTrak, "mdia");
  const inMdia = mdia && boxesIn(b, mdia.body, mdia.to);
  const mdhd = inMdia && only(inMdia, "mdhd");
  const hdlr = inMdia && only(inMdia, "hdlr");
  const minf = inMdia && only(inMdia, "minf");
  if (!tkhd || !mdhd || !hdlr || !minf) return null;
  const kind = name(b, hdlr.body + 8);
  if (kind !== "vide" && kind !== "soun") return null;
  const inMinf = boxesIn(b, minf.body, minf.to);
  const stbl = inMinf && only(inMinf, "stbl");
  const t = stbl && boxesIn(b, stbl.body, stbl.to);
  if (!t) return null;
  const [stsd, stsz, stsc, stts] = ["stsd", "stsz", "stsc", "stts"].map((x) => only(t, x));
  const [stco, co64, stss, ctts] = ["stco", "co64", "stss", "ctts"].map((x) => only(t, x));
  if (!stsd || !stsz || !stsc || !stts || (!stco && !co64)) return null;
  // One way to decode the whole track; an edited film with several is left alone.
  if (v.getUint32(stsd.body + 4) !== 1) return null;
  const same = v.getUint32(stsz.body + 4);
  const count = v.getUint32(stsz.body + 8);
  if (count === 0 || count > MAX_SAMPLES || (same === 0 && stsz.body + 12 + count * 4 > stsz.to)) return null;
  const sizes = Array.from({ length: count }, (_, i) => same || v.getUint32(stsz.body + 12 + i * 4));
  const chunks = (stco ? table(b, stco, 1) : table(b, co64!, 1, 8))?.map((r) => r[0]!);
  const runs = table(b, stsc, 3);
  const pace = table(b, stts, 2);
  if (!chunks || !runs?.length || !pace) return null;

  const offsets: number[] = [];
  for (let c = 0, run = 0; c < chunks.length && offsets.length < count; c++) {
    while (run + 1 < runs.length && runs[run + 1]![0]! <= c + 1) run++;
    let at = chunks[c]!;
    for (let k = 0; k < runs[run]![1]! && offsets.length < count; k++) {
      const size = sizes[offsets.length]!;
      if (at + size > end) return null;
      offsets.push(at);
      at += size;
    }
  }
  const spread = (rows: number[][]): number[] | null => {
    const out: number[] = [];
    for (const [n, value] of rows) {
      if (out.length + n! > count) return null;
      for (let k = 0; k < n!; k++) out.push(value!);
    }
    return out.length === count ? out : null;
  };
  const steps = spread(pace);
  const late = ctts ? table(b, ctts, 2) : null;
  const shift = late && spread(late.map(([n, x]) => [n!, x! | 0]));
  if (offsets.length !== count || !steps || (ctts && !shift)) return null;
  const times = [0];
  for (const s of steps) times.push(times.at(-1)! + s);
  const keys = stss ? (table(b, stss, 1)?.map((r) => r[0]! - 1) ?? null) : null;
  if (keys && (keys[0] !== 0 || keys.some((k, i) => k >= count || (i > 0 && k <= keys[i - 1]!)))) return null;
  const scale = v.getUint32(mdhd.body + (b[mdhd.body] === 1 ? 20 : 12));
  if (!scale || times.at(-1) === 0) return null;
  return { kind, scale, tkhd, mdhd, hdlr, media: inMinf!.filter((x) => x.type !== "stbl"), stsd, offsets, sizes, times, shift, keys };
}

/** First sample of a track that plays at `secs` or later. */
const sampleAt = (t: Track, secs: number): number => {
  let [lo, hi] = [0, t.sizes.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t.times[mid]! / t.scale < secs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

const secsOf = (t: Track): number => t.times.at(-1)! / t.scale;

/** `n` stretches of a sound, each its own part. */
function soundParts(tracks: Track[], sound: number, n: number, prefix = ""): MoviePart[] {
  const t = tracks[sound]!;
  const secs = secsOf(t);
  const edge = (i: number) => Math.floor((i * t.sizes.length) / n);
  return Array.from({ length: n }, (_, i) => ({
    label: `${prefix}${formatTime((i * secs) / n, secs / n)} to ${formatTime(((i + 1) * secs) / n, secs / n)}`,
    still: false,
    take: [{ track: sound, from: edge(i), to: edge(i + 1) }],
  }));
}

/**
 * Reads the index of a film or a recording and names its parts. Reads nothing
 * else, so the answer is the same for the whole file and for one whose other
 * bytes are still locked. Null for a file it cannot cut.
 */
export function readMovie(b: Uint8Array): Movie | null {
  const top = b.length > 16 && ["ftyp", "moov", "mdat", "wide", "free", "skip"].includes(name(b, 4)) ? boxesIn(b, 0, b.length) : null;
  const moov = top && only(top, "moov");
  if (!moov || top.some((x) => x.type === "moof")) return null;
  const inMoov = boxesIn(b, moov.body, moov.to);
  const mvhd = inMoov && only(inMoov, "mvhd");
  if (!mvhd) return null;
  const tracks: Track[] = [];
  for (const trak of inMoov.filter((x) => x.type === "trak")) {
    const t = trackOf(b, trak, b.length);
    // Subtitles and time codes are not shown. A picture or a sound that cannot be read ends it.
    if (t) tracks.push(t);
    else if (["vide", "soun"].some((k) => holds(b, trak, k))) return null;
  }
  const film = tracks.findIndex((t) => t.kind === "vide");
  const sound = tracks.findIndex((t) => t.kind === "soun");
  let parts: MoviePart[] = [];
  if (film < 0 && sound >= 0) {
    const secs = secsOf(tracks[sound]!);
    const n = Math.min(MAX_PARTS, Math.max(12, Math.round(secs / CLIP_SECS)), Math.floor(tracks[sound]!.sizes.length / 8));
    if (n >= MIN_PARTS) parts = soundParts(tracks, sound, n);
  } else if (film >= 0) parts = filmParts(tracks, film, sound);
  if (parts.length === 0) return null;
  // Only the heads of the other boxes: they show that there is one index and where everything lies.
  const index = top.map((x) => (x === moov || x.type === "ftyp" ? { from: x.from, to: x.to } : { from: x.from, to: x.body }));
  return { type: film < 0 ? "audio/mp4" : "video/mp4", parts, index, tracks, mvhd };
}

/** Whether a track that could not be read is one of pictures or sound. */
function holds(b: Uint8Array, trak: Box, kind: string): boolean {
  const mdia = boxesIn(b, trak.body, trak.to)?.find((x) => x.type === "mdia");
  const hdlr = mdia && boxesIn(b, mdia.body, mdia.to)?.find((x) => x.type === "hdlr");
  return !hdlr || name(b, hdlr.body + 8) === kind;
}

function filmParts(tracks: Track[], film: number, sound: number): MoviePart[] {
  const t = tracks[film]!;
  const count = t.sizes.length;
  const secs = secsOf(t);
  const keys = t.keys ?? Array.from({ length: count }, (_, i) => i);
  const at = (sample: number) => t.times[sample]! / t.scale;
  // Clips begin at pictures that need no other one.
  const length = Math.max(1, secs / MAX_PARTS);
  const starts = [0];
  for (const k of keys) if (at(k) - at(starts.at(-1)!) >= length - 1e-6) starts.push(k);
  if (starts.length >= MIN_CLIPS) {
    return starts.map((from, i) => {
      const to = starts[i + 1] ?? count;
      const take = [{ track: film, from, to }];
      if (sound >= 0) {
        const heard = { track: sound, from: sampleAt(tracks[sound]!, at(from)), to: i + 1 < starts.length ? sampleAt(tracks[sound]!, at(to)) : tracks[sound]!.sizes.length };
        if (heard.to > heard.from) take.push(heard);
      }
      return { label: `${formatTime(at(from), length)} to ${formatTime(at(to), length)}`, still: false, take };
    });
  }
  // A short film in few long stretches: the single pictures it is built on, and its sound in pieces.
  const stills = keys.filter((_, i) => i % Math.ceil(keys.length / MAX_PARTS) === 0).map((k) => ({ label: `Picture at ${formatTime(at(k), 1)}`, still: true, take: [{ track: film, from: k, to: k + 1 }] }));
  const heard = sound >= 0 ? Math.min(12, Math.floor(tracks[sound]!.sizes.length / 8)) : 0;
  return heard >= MIN_PARTS ? [...stills, ...soundParts(tracks, sound, heard, "Sound ")] : stills;
}

/** The bytes of the file that part `n` needs. */
export function movieSpans(m: Movie, n: number): Span[] {
  const out = [...m.index];
  for (const { track, from, to } of m.parts[n]!.take) {
    const t = m.tracks[track]!;
    for (let i = from; i < to; i++) out.push({ from: t.offsets[i]!, to: t.offsets[i]! + t.sizes[i]! });
  }
  return out;
}

const u32 = (...n: number[]): Uint8Array => {
  const out = new Uint8Array(n.length * 4);
  n.forEach((x, i) => view(out).setUint32(i * 4, x >>> 0));
  return out;
};
const box = (type: string, ...body: Uint8Array[]): Uint8Array => {
  const head = u32(body.reduce((n, p) => n + p.length, 8), 0);
  [...type].forEach((c, i) => (head[4 + i] = c.charCodeAt(0)));
  return concatBytes(head, ...body);
};
/** `[count, value]` for every stretch of equal values. */
function runsOf(values: number[]): number[] {
  const out: number[] = [];
  for (const x of values) {
    if (out.length && out.at(-1) === x) out[out.length - 2]!++;
    else out.push(1, x);
  }
  return out;
}

/** A header box with another duration. `early` and `late` are where it stands in the short and in the long form. */
function lasting(b: Uint8Array, from: Box, duration: number, early: number, late: number): Uint8Array {
  const copy = b.slice(from.from, from.to);
  const body = from.body - from.from;
  if (copy[body] === 1) {
    view(copy).setUint32(body + late, 0);
    view(copy).setUint32(body + late + 4, duration);
  } else view(copy).setUint32(body + early, duration);
  return copy;
}

/** Part `n` as a small file that plays by itself. `b` needs only the bytes that `movieSpans` names. */
export function movieClip(b: Uint8Array, m: Movie, n: number): Uint8Array {
  const { take } = m.parts[n]!;
  const scale = view(b).getUint32(m.mvhd.body + (b[m.mvhd.body] === 1 ? 20 : 12)) || 1000;
  const data = take.map(({ track, from, to }) => concatBytes(...Array.from({ length: to - from }, (_, i) => b.subarray(m.tracks[track]!.offsets[from + i]!, m.tracks[track]!.offsets[from + i]! + m.tracks[track]!.sizes[from + i]!))));
  const traks = (starts: number[]) =>
    take.map(({ track, from, to }, i) => {
      const t = m.tracks[track]!;
      const lasts = t.times[to]! - t.times[from]!;
      const inMovie = Math.ceil((lasts * scale) / t.scale);
      const steps = Array.from({ length: to - from }, (_, k) => t.times[from + k + 1]! - t.times[from + k]!);
      const shift = t.shift?.slice(from, to);
      // Pictures may be shown later than they are read. The list starts the clip at its first one.
      const first = shift ? Math.max(0, Math.min(...shift.map((s, k) => t.times[from + k]! - t.times[from]! + s))) : 0;
      const keys = t.keys?.filter((k) => k >= from && k < to).map((k) => k - from + 1);
      const stbl = box(
        "stbl",
        b.slice(t.stsd.from, t.stsd.to),
        ...[runsOf(steps)].map((r) => box("stts", u32(0, r.length / 2, ...r))),
        ...(shift ? [runsOf(shift)].map((r) => box("ctts", u32(shift.some((s) => s < 0) ? 1 << 24 : 0, r.length / 2, ...r))) : []),
        ...(keys ? [box("stss", u32(0, keys.length, ...keys))] : []),
        box("stsc", u32(0, 1, 1, to - from, 1)),
        box("stsz", u32(0, 0, to - from, ...t.sizes.slice(from, to))),
        box("stco", u32(0, 1, starts[i]!)),
      );
      return box(
        "trak",
        lasting(b, t.tkhd, inMovie, 20, 28),
        box("edts", box("elst", u32(0, 1, inMovie, first, 0x10000))),
        box("mdia", lasting(b, t.mdhd, lasts, 16, 24), b.slice(t.hdlr.from, t.hdlr.to), box("minf", ...t.media.map((x) => b.slice(x.from, x.to)), stbl)),
      );
    });
  const longest = Math.max(...take.map(({ track, from, to }) => Math.ceil(((m.tracks[track]!.times[to]! - m.tracks[track]!.times[from]!) * scale) / m.tracks[track]!.scale)));
  const ftyp = box("ftyp", new TextEncoder().encode("isom"), u32(512), new TextEncoder().encode("isomiso2mp41"));
  const moovOf = (starts: number[]) => box("moov", lasting(b, m.mvhd, longest, 16, 24), ...traks(starts));
  // The index has the same length whatever the numbers in it are.
  let at = ftyp.length + moovOf(take.map(() => 0)).length + 8;
  const starts = data.map((d) => (at += d.length) - d.length);
  return concatBytes(ftyp, moovOf(starts), box("mdat", ...data));
}
