import sharp, { type Sharp } from "sharp";
import { squareBox, type PictureGrid } from "@paidmark/sdk";

/** Both pictures are compared in blocks of this many pixels a side. */
const BLOCK = 16;
/** Mean difference per colour channel (0 to 255) of a whole square that another decoder and a new compression may cause. */
const TOLERANCE = 12;
/** The same for its worst block. */
const BLOCK_TOLERANCE = 45;
/** How much of its fine detail a square may lose or gain. A blurred or enlarged picture is far below, an invented one above. */
const DETAIL = [0.55, 1.8] as const;
/** Root mean square step between neighbouring pixels below which a square is plain and has no detail to compare. */
const PLAIN = 1.5;
const MAX_PIXELS = 60_000_000;

type Pixels = { data: Buffer; info: { width: number; height: number } };

const pixels = (img: Sharp): Promise<Pixels> => img.flatten({ background: "#ffffff" }).toColorspace("srgb").removeAlpha().raw().toBuffer({ resolveWithObject: true });

/** Root mean square step from each pixel to its right and lower neighbour. A blur spreads an edge and lowers it; the plain mean would stay. */
function detail({ data, info: { width, height } }: Pixels): number {
  let sum = 0;
  const row = width * 3;
  for (let y = 0; y < height - 1; y++) {
    for (let x = 0; x < row - 3; x++) {
      const i = y * row + x;
      sum += (data[i]! - data[i + 3]!) ** 2 + (data[i]! - data[i + row]!) ** 2;
    }
  }
  return Math.sqrt(sum / Math.max(1, (height - 1) * (row - 3) * 2));
}

/** Mean difference of the whole and of the worst block. */
function difference(a: Pixels, b: Pixels): { mean: number; worst: number } {
  const { width, height } = a.info;
  let all = 0;
  let worst = 0;
  for (let top = 0; top < height; top += BLOCK) {
    for (let left = 0; left < width; left += BLOCK) {
      let sum = 0;
      const [bottom, right] = [Math.min(height, top + BLOCK), Math.min(width, left + BLOCK)];
      for (let y = top; y < bottom; y++) for (let i = (y * width + left) * 3, end = (y * width + right) * 3; i < end; i++) sum += Math.abs(a.data[i]! - b.data[i]!);
      all += sum;
      worst = Math.max(worst, sum / ((bottom - top) * (right - left) * 3));
    }
  }
  return { mean: all / a.data.length, worst };
}

/**
 * Whether the squares a studio lets its client open show the file it locked,
 * pixel by pixel in their own size. Null when they do. The file has to be at
 * least as large as the picture the squares were cut from, so nobody sells a
 * small picture with samples of a large one.
 */
export async function squaresProblem(file: Uint8Array, grid: PictureGrid, squares: Uint8Array[]): Promise<string | null> {
  let whole: Pixels;
  try {
    const turned = await sharp(file, { limitInputPixels: MAX_PIXELS }).rotate().toBuffer({ resolveWithObject: true });
    if (turned.info.width < grid.width || turned.info.height < grid.height) return `the locked picture has ${turned.info.width} by ${turned.info.height} pixels, fewer than its squares promise`;
    whole = await pixels(sharp(turned.data, { limitInputPixels: MAX_PIXELS }).resize(grid.width, grid.height, { fit: "fill" }));
  } catch {
    return "the squares belong to a picture, and the file is none";
  }
  for (let n = 0; n < squares.length; n++) {
    const { x, y, w, h } = squareBox(grid, n);
    // This check reads the first picture of an animation, a browser shows all of them.
    const raw = Buffer.from(squares[n]!);
    if (raw.includes("acTL") || raw.includes("ANMF")) return `square ${n + 1} is an animation`;
    const part = await pixels(sharp(squares[n]!, { limitInputPixels: MAX_PIXELS })).catch(() => null);
    if (!part) return `square ${n + 1} is not a picture`;
    if (part.info.width !== w || part.info.height !== h) return `square ${n + 1} has another size than its place in the picture`;
    const place: Pixels = { data: Buffer.alloc(w * h * 3), info: { width: w, height: h } };
    for (let r = 0; r < h; r++) whole.data.copy(place.data, r * w * 3, ((y + r) * grid.width + x) * 3, ((y + r) * grid.width + x + w) * 3);
    const off = difference(part, place);
    if (off.mean > TOLERANCE || off.worst > BLOCK_TOLERANCE) return `square ${n + 1} was not cut from the locked file`;
    const [shown, real] = [detail(part), detail(place)];
    if (Math.max(shown, real) > PLAIN && (real / shown < DETAIL[0] || real / shown > DETAIL[1])) return `square ${n + 1} is ${real < shown ? "sharper" : "less sharp"} than the locked file`;
  }
  return null;
}
