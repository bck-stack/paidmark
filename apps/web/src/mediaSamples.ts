/**
 * Samples of a PDF, a recording or a film: pages, clips and single frames,
 * cut on this device. A server cannot repeat these, so the client's page says
 * that the studio made them.
 */
import { PARCEL_MAX_SAMPLES_BYTES } from "@paidmark/sdk/browser";
import { blurred, cutCanvas, encode, type Samples, type Work } from "./preview";

const MAX_PAGES = 60;
const PAGE_WIDTH = 1_100;
/** A document this short is cut into parts of its pages; a whole page would be too much of it. */
const SHORT_PAGES = 5;
const CLIP_SECS = 5;
const MAX_CLIPS = 20;
const CLIP_RATE = 22_050;
const FRAMES = 24;
const FRAME_WIDTH = 1_280;
const FILM_WAIT_MS = 15_000;

/** A place in a recording. `step` is how far apart the parts are: with less than two seconds, tenths tell them apart. */
export const timeLabel = (secs: number, step: number): string => {
  const tenths = Math.floor(secs * 10 + 1e-6);
  const s = Math.floor(tenths / 10);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}${step < 2 ? `.${tenths % 10}` : ""}`;
};
const fits = (parts: Uint8Array[]) => parts.reduce((n, p) => n + p.length, 0) <= PARCEL_MAX_SAMPLES_BYTES;
/** `n` numbers from 0 to `of` - 1, evenly apart. */
const spread = (n: number, of: number): number[] => (of <= n ? Array.from({ length: of }, (_, i) => i) : Array.from({ length: n }, (_, i) => Math.floor((i * of) / n)));

async function cutPdf(file: File): Promise<Work | null> {
  const [{ getDocument, GlobalWorkerOptions }, worker] = await Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")]);
  GlobalWorkerOptions.workerSrc = worker.default;
  const loading = getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
  const pdf = await loading.promise;
  try {
    const draw = async (n: number, width: number) => {
      const page = await pdf.getPage(n + 1);
      const viewport = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      await page.render({ canvas, viewport, background: "#ffffff" }).promise;
      page.cleanup();
      return canvas;
    };
    const preview = await blurred(await draw(0, PAGE_WIDTH));
    const pages = spread(MAX_PAGES, pdf.numPages);
    for (const [width, quality] of [[PAGE_WIDTH, 0.85], [900, 0.75], [700, 0.6]] as const) {
      const parts: Uint8Array[] = [];
      const labels: string[] = [];
      let type = "";
      for (const n of pages) {
        const cut = await cutCanvas(await draw(n, width), pdf.numPages > SHORT_PAGES ? 1 : 2, pdf.numPages > SHORT_PAGES ? 1 : 6, quality);
        if (!cut) return null;
        type = cut.type;
        cut.parts.forEach((p, i) => {
          parts.push(p);
          labels.push(cut.parts.length > 1 ? `Page ${n + 1}, part ${i + 1}` : `Page ${n + 1}`);
        });
      }
      if (fits(parts)) return { preview, samples: { grid: null, type, labels, parts } };
    }
    return { preview, samples: null };
  } finally {
    void loading.destroy();
  }
}

/** One channel, 16 bits, as a WAV file. */
export function wav(sound: Float32Array, rate: number): Uint8Array {
  const out = new DataView(new ArrayBuffer(44 + sound.length * 2));
  const word = (at: number, s: string) => [...s].forEach((c, i) => out.setUint8(at + i, c.charCodeAt(0)));
  word(0, "RIFF");
  out.setUint32(4, 36 + sound.length * 2, true);
  word(8, "WAVEfmt ");
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, 1, true);
  out.setUint32(24, rate, true);
  out.setUint32(28, rate * 2, true);
  out.setUint16(32, 2, true);
  out.setUint16(34, 16, true);
  word(36, "data");
  out.setUint32(40, sound.length * 2, true);
  sound.forEach((v, i) => out.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, v)) * 32_767), true));
  return new Uint8Array(out.buffer);
}

/** Clips of a recording, evenly apart. A short one gets shorter clips, so that five never make up the whole. */
export function clips(sound: Float32Array, rate: number): Samples | null {
  const secs = sound.length / rate;
  const length = Math.min(CLIP_SECS, secs / 12);
  if (length < 0.5) return null;
  const all = Math.floor(secs / length);
  const starts = spread(MAX_CLIPS, all).map((n) => n * length);
  return {
    grid: null,
    type: "audio/wav",
    labels: starts.map((s) => `${timeLabel(s, length)} to ${timeLabel(s + length, length)}`),
    parts: starts.map((s) => wav(sound.subarray(Math.round(s * rate), Math.round((s + length) * rate)), rate)),
  };
}

async function cutSound(file: File): Promise<Work | null> {
  const ctx = new OfflineAudioContext(1, 1, CLIP_RATE);
  const heard = await ctx.decodeAudioData(await file.arrayBuffer());
  const one = new OfflineAudioContext(1, Math.max(1, Math.ceil(heard.duration * CLIP_RATE)), CLIP_RATE);
  const source = one.createBufferSource();
  source.buffer = heard;
  source.connect(one.destination);
  source.start();
  const samples = clips((await one.startRendering()).getChannelData(0), CLIP_RATE);
  return samples && { preview: null, samples };
}

const once = (on: HTMLVideoElement, event: string) =>
  new Promise<void>((done, fail) => {
    const t = setTimeout(() => fail(new Error("this film cannot be read here")), FILM_WAIT_MS);
    on.addEventListener(event, () => (clearTimeout(t), done()), { once: true });
    on.addEventListener("error", () => (clearTimeout(t), fail(new Error("this film cannot be read here"))), { once: true });
  });

async function cutFilm(file: File): Promise<Work | null> {
  const film = document.createElement("video");
  film.muted = true;
  film.playsInline = true;
  film.preload = "auto";
  const url = URL.createObjectURL(file);
  try {
    const ready = once(film, "loadeddata");
    film.src = url;
    await ready;
    if (!film.videoWidth || !Number.isFinite(film.duration)) return null;
    const scale = Math.min(1, FRAME_WIDTH / film.videoWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(film.videoWidth * scale);
    canvas.height = Math.round(film.videoHeight * scale);
    const parts: Uint8Array[] = [];
    const labels: string[] = [];
    let type = "";
    let preview: Work["preview"] = null;
    for (let i = 0; i < FRAMES; i++) {
      const at = ((i + 0.5) * film.duration) / FRAMES;
      const there = once(film, "seeked");
      film.currentTime = at;
      await there;
      canvas.getContext("2d")!.drawImage(film, 0, 0, canvas.width, canvas.height);
      const blob = await encode(canvas, 0.8);
      if (!blob) return null;
      type = blob.type;
      parts.push(new Uint8Array(await blob.arrayBuffer()));
      labels.push(`Frame at ${timeLabel(at, film.duration / FRAMES)}`);
      if (i === FRAMES / 2) preview = await blurred(canvas);
    }
    return { preview, samples: fits(parts) ? { grid: null, type, labels, parts } : null };
  } finally {
    film.removeAttribute("src");
    URL.revokeObjectURL(url);
  }
}

/** Null for every other kind of file. */
export async function cutMedia(file: File): Promise<Work | null> {
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) return cutPdf(file);
  if (file.type.startsWith("audio/")) return cutSound(file);
  if (file.type.startsWith("video/")) return cutFilm(file);
  return null;
}
