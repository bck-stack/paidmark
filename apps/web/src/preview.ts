/** Small marked previews of a finished file, made on this device. */
import { PARCEL_MAX_PREVIEW_BYTES } from "@paidmark/sdk/browser";

const MAX_SIDE = 900;
const TEXT_LINES = 24;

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

async function finish(canvas: HTMLCanvasElement): Promise<Preview> {
  mark(canvas.getContext("2d")!, canvas.width, canvas.height);
  for (const quality of [0.72, 0.5, 0.3]) {
    // Safari writes no WebP and answers with PNG, so it gets JPEG.
    for (const type of ["image/webp", "image/jpeg"]) {
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, type, quality));
      if (blob?.type === type && blob.size <= PARCEL_MAX_PREVIEW_BYTES) return { bytes: new Uint8Array(await blob.arrayBuffer()), type, url: await dataUrl(blob) };
    }
  }
  throw new Error("no preview small enough could be made of this picture");
}

/** A picture, at most 900 pixels wide or high, with the mark across it. */
export async function picturePreview(file: Blob): Promise<Preview> {
  const img = new Image();
  img.src = await dataUrl(file);
  await img.decode();
  // An SVG without a size of its own reports 0.
  const w = img.naturalWidth || MAX_SIDE;
  const h = img.naturalHeight || MAX_SIDE;
  const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return finish(canvas);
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
