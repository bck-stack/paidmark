import sharp from "sharp";
import type { SquareGrid } from "@paidmark/sdk";

/** Every square is compared on a grid of this many cells a side. */
const CELLS = 4;
/** Mean difference per colour channel (0 to 255) that another decoder and a new compression may cause. */
const TOLERANCE = 18;
const MAX_PIXELS = 60_000_000;

const small = (bytes: Uint8Array, width: number, height: number) =>
  sharp(bytes, { limitInputPixels: MAX_PIXELS }).rotate().flatten({ background: "#ffffff" }).toColorspace("srgb").resize(width, height, { fit: "fill", kernel: "cubic" }).removeAlpha().raw().toBuffer();

/**
 * Whether the squares a studio lets its client open were cut from the file it
 * locked. Null when they were. Coarse on purpose: the client's browser compares
 * every square with the hash on the ledger, this looks for another picture.
 */
export async function squaresProblem(file: Uint8Array, grid: SquareGrid, squares: Uint8Array[]): Promise<string | null> {
  const width = grid.cols * CELLS;
  let whole: Buffer;
  try {
    whole = await small(file, width, grid.rows * CELLS);
  } catch {
    return "the squares belong to a picture, and the file is none";
  }
  for (let n = 0; n < squares.length; n++) {
    const part = await small(squares[n]!, CELLS, CELLS).catch(() => null);
    if (part?.length !== CELLS * CELLS * 3) return `square ${n + 1} is not a picture`;
    const [col, row] = [n % grid.cols, Math.floor(n / grid.cols)];
    let off = 0;
    for (let y = 0; y < CELLS; y++) {
      for (let x = 0; x < CELLS * 3; x++) off += Math.abs(part[y * CELLS * 3 + x]! - whole[((row * CELLS + y) * width + col * CELLS) * 3 + x]!);
    }
    if (off / part.length > TOLERANCE) return `square ${n + 1} was not cut from the locked file`;
  }
  return null;
}
