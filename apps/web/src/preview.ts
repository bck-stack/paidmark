/** Small marked previews of a finished file, made on this device. */
import { PARCEL_MAX_PREVIEW_BYTES, PARCEL_MAX_SQUARES_BYTES, squareBox, type SquareGrid } from "@paidmark/sdk/browser";

const MAX_SIDE = 900;
const TEXT_LINES = 24;
/** Squares of a picture: about this many, and no larger than this side in all. */
const SQUARES = 40;
const MAX_CUT_SIDE = 2_400;
/** Kinds of pictures that every decoder draws the same way. */
const CUT_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

export interface Preview {
  bytes: Uint8Array;
  type: string;
  url: string;
}

const dataUrl = (file: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error("the file could not be read"));
    r.readAsDataURL(file);
  });

function mark(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const size = Math.max(16, Math.round(Math.max(width, height) / 18));
  ctx.save();
  ctx.translate(width / 2, height / 2);
  ctx.rotate(-Math.PI / 7);
  ctx.font = `700 ${size}px sans-serif`;
  ctx.textAlign = "center";
  // White under dark, so the mark stays visible on every picture.
  ctx.lineWidth = Math.max(2, size / 9);
  ctx.strokeStyle = "rgba(255,255,255,0.55)";
  ctx.fillStyle = "rgba(24,30,54,0.42)";
  const reach = Math.hypot(width, height) / 2;
  const words = "PREVIEW  ·  NOT PAID YET";
  const step = ctx.measureText(words).width + size * 2;
  for (let y = -reach, row = 0; y <= reach; y += size * 3.2, row++) {
    for (let x = -reach - (row % 2) * (step / 2); x <= reach + step; x += step) {
      ctx.strokeText(words, x, y);
      ctx.fillText(words, x, y);
    }
  }
  ctx.restore();
}

/** The canvas as WebP; Safari writes none and answers with PNG, so it gets JPEG. */
async function encode(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  for (const type of ["image/webp", "image/jpeg"]) {
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, type, quality));
    if (blob?.type === type) return blob;
  }
  return null;
}

/** `img` on white, `width` by `height`. */
function drawn(img: CanvasImageSource, width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function decoded(file: Blob): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = await dataUrl(file);
  await img.decode();
  return img;
}

async function finish(canvas: HTMLCanvasElement, marked = true): Promise<Preview> {
  if (marked) mark(canvas.getContext("2d")!, canvas.width, canvas.height);
  for (const quality of [0.72, 0.5, 0.3]) {
    const blob = await encode(canvas, quality);
    if (blob && blob.size <= PARCEL_MAX_PREVIEW_BYTES) return { bytes: new Uint8Array(await blob.arrayBuffer()), type: blob.type, url: await dataUrl(blob) };
  }
  throw new Error("no preview small enough could be made of this picture");
}

/** A picture, at most 900 pixels wide or high, with the mark across it. */
export async function picturePreview(file: Blob): Promise<Preview> {
  const img = await decoded(file);
  // An SVG without a size of its own reports 0.
  const w = img.naturalWidth || MAX_SIDE;
  const h = img.naturalHeight || MAX_SIDE;
  const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
  return finish(drawn(img, w * scale, h * scale));
}

export type CutPicture = Omit<SquareGrid, "hashes"> & { parts: Uint8Array[] };

/**
 * A picture for the client to try before paying: one blurred view of the
 * whole, and squares of the real thing. Null for a file that is no such picture.
 */
export async function cutPicture(file: File): Promise<{ preview: Preview; squares: CutPicture } | null> {
  if (!CUT_TYPES.has(file.type)) return null;
  const img = await decoded(file).catch(() => null);
  if (!img?.naturalWidth) return null;
  const scale = Math.min(1, MAX_CUT_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const whole = drawn(img, img.naturalWidth * scale, img.naturalHeight * scale);
  const { width, height } = whole;
  const rows = Math.max(1, Math.min(12, Math.round(Math.sqrt((SQUARES * height) / width))));
  const cols = Math.max(1, Math.min(12, Math.round(SQUARES / rows), width));
  if (height < rows || width / cols < 24 || height / rows < 24) return null;
  for (const quality of [0.92, 0.75, 0.5]) {
    const parts: Uint8Array[] = [];
    let type = "";
    for (let n = 0; n < cols * rows; n++) {
      const { x, y, w, h } = squareBox({ cols, rows, width, height }, n);
      const part = document.createElement("canvas");
      part.width = w;
      part.height = h;
      part.getContext("2d")!.drawImage(whole, x, y, w, h, 0, 0, w, h);
      const blob = await encode(part, quality);
      if (!blob) return null;
      type = blob.type;
      parts.push(new Uint8Array(await blob.arrayBuffer()));
    }
    if (parts.reduce((n, p) => n + p.length, 0) > PARCEL_MAX_SQUARES_BYTES) continue;
    // Fewer pixels than the page shows: colours and masses, no detail.
    const dim = drawn(whole, 40, (40 * height) / width);
    return { preview: await finish(drawn(dim, 800, (800 * height) / width), false), squares: { cols, rows, width, height, type, parts } };
  }
  return null;
}

/** The first lines of a text on a marked page. */
async function textPreview(file: Blob): Promise<Preview> {
  const lines = (await file.slice(0, 8_000).text()).split(/\r?\n/).slice(0, TEXT_LINES);
  const canvas = document.createElement("canvas");
  canvas.width = MAX_SIDE;
  canvas.height = 80 + TEXT_LINES * 24;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#1f2540";
  ctx.font = "17px monospace";
  lines.forEach((line, i) => ctx.fillText(line.replace(/\t/g, "  ").slice(0, 84), 32, 52 + i * 24));
  return finish(canvas);
}

/** A preview of what the browser can draw itself; null for every other kind of file. */
export async function autoPreview(file: File): Promise<Preview | null> {
  if (file.type.startsWith("image/")) return picturePreview(file).catch(() => null);
  if (file.type.startsWith("text/") || /\.(txt|md|csv|json)$/i.test(file.name)) return textPreview(file);
  return null;
}
