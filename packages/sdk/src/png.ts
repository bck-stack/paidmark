/**
 * Lossless PNG encoding, decoding, and grid assembly for self-contained
 * picture deliveries. Uses only fflate and plain typed arrays so browser and
 * server produce the exact same bytes for the same pixels.
 */
import { Unzlib, Zlib, zlibSync } from "fflate";
import { concatBytes } from "./bytes.js";
import { PARCEL_FREE_SAMPLES, PARCEL_MAX_FILE_BYTES, PARCEL_MAX_SAMPLES, squareBox, type PictureGrid } from "./parcel.js";

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const MAX_SIDE = 20_000;
const MAX_PIXELS = 25_000_000;
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const ADAM7: readonly [number, number, number, number][] = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
];

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array, from = 0, to = bytes.length): number {
  let c = 0xffffffff;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function unfilter(raw: Uint8Array, width: number, height: number, bpp: number, rowBytes: number, offset: number): { data: Uint8Array; next: number } {
  const out = new Uint8Array(height * rowBytes);
  let at = offset;
  for (let y = 0; y < height; y++) {
    const filter = raw[at++];
    if (filter === undefined || at + rowBytes > raw.length) throw new Error("truncated PNG image data");
    const row = y * rowBytes;
    const prev = (y - 1) * rowBytes;
    for (let i = 0; i < rowBytes; i++) {
      const x = raw[at++]!;
      const a = i >= bpp ? out[row + i - bpp]! : 0;
      const b = y > 0 ? out[prev + i]! : 0;
      const c = y > 0 && i >= bpp ? out[prev + i - bpp]! : 0;
      if (filter === 0) out[row + i] = x;
      else if (filter === 1) out[row + i] = (x + a) & 0xff;
      else if (filter === 2) out[row + i] = (x + b) & 0xff;
      else if (filter === 3) out[row + i] = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out[row + i] = (x + paeth(a, b, c)) & 0xff;
      else throw new Error("unknown PNG filter");
    }
  }
  return { data: out, next: at };
}

function sampleBits(row: Uint8Array, rowOffset: number, x: number, bitDepth: number): number {
  if (bitDepth === 8) return row[rowOffset + x]!;
  if (bitDepth === 16) return row[rowOffset + x * 2]!;
  const perByte = 8 / bitDepth;
  const shift = 8 - bitDepth * ((x % perByte) + 1);
  return (row[rowOffset + Math.floor(x / perByte)]! >> shift) & ((1 << bitDepth) - 1);
}

function writeRgbaRow(
  src: Uint8Array,
  srcRow: number,
  width: number,
  colorType: number,
  bitDepth: number,
  palette: Uint8Array | null,
  trns: Uint8Array | null,
  put: (x: number, r: number, g: number, b: number, a: number) => void,
): void {
  const scale = bitDepth < 8 ? 255 / ((1 << bitDepth) - 1) : 1;
  const step = bitDepth === 16 ? 2 : 1;
  if (colorType === 6) {
    for (let x = 0; x < width; x++) {
      const i = srcRow + x * 4 * step;
      put(x, src[i]!, src[i + step]!, src[i + 2 * step]!, src[i + 3 * step]!);
    }
    return;
  }
  if (colorType === 2) {
    const tR = trns && trns.length >= 6 ? trns[bitDepth === 16 ? 0 : 1]! : -1;
    const tG = trns && trns.length >= 6 ? trns[bitDepth === 16 ? 2 : 3]! : -1;
    const tB = trns && trns.length >= 6 ? trns[bitDepth === 16 ? 4 : 5]! : -1;
    for (let x = 0; x < width; x++) {
      const i = srcRow + x * 3 * step;
      const [r, g, b] = [src[i]!, src[i + step]!, src[i + 2 * step]!];
      put(x, r, g, b, r === tR && g === tG && b === tB ? 0 : 255);
    }
    return;
  }
  if (colorType === 4) {
    for (let x = 0; x < width; x++) {
      const i = srcRow + x * 2 * step;
      const g = src[i]!;
      put(x, g, g, g, src[i + step]!);
    }
    return;
  }
  if (colorType === 0) {
    const tG = trns && trns.length >= 2 ? (bitDepth === 16 ? trns[0]! : trns[1]!) : -1;
    for (let x = 0; x < width; x++) {
      const raw = sampleBits(src, srcRow, x, bitDepth);
      const g = Math.round(raw * scale);
      put(x, g, g, g, raw === tG ? 0 : 255);
    }
    return;
  }
  if (colorType === 3) {
    if (!palette) throw new Error("indexed PNG has no palette");
    for (let x = 0; x < width; x++) {
      const idx = sampleBits(src, srcRow, x, bitDepth);
      const p = idx * 3;
      if (p + 2 >= palette.length) throw new Error("PNG palette index out of range");
      const a = trns && idx < trns.length ? trns[idx]! : 255;
      put(x, palette[p]!, palette[p + 1]!, palette[p + 2]!, a);
    }
    return;
  }
  throw new Error("unsupported PNG colour type");
}

/** Inflates `packed`, which has to give exactly `expected` bytes. Stops at the first byte too many, so a small file cannot fill the memory. */
function inflateExactly(packed: Uint8Array, expected: number): Uint8Array {
  const out = new Uint8Array(expected);
  let at = 0;
  const stream = new Unzlib((part) => {
    if (at + part.length > expected) throw new Error("PNG image data is longer than its header says");
    out.set(part, at);
    at += part.length;
  });
  const STEP = 16_384;
  for (let from = 0; from < packed.length; from += STEP) stream.push(packed.subarray(from, from + STEP), from + STEP >= packed.length);
  if (at !== expected) throw new Error("truncated PNG image data");
  return out;
}

export interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
}

/** Decodes any standard PNG into 8-bit RGBA pixels. */
export function decodePng(bytes: Uint8Array): DecodedPng {
  if (bytes.length < 33 || SIG.some((b, i) => bytes[i] !== b)) throw new Error("not a PNG picture");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let at = 8;
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4]!, bytes[at + 5]!, bytes[at + 6]!, bytes[at + 7]!);
    const dataStart = at + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) throw new Error("truncated PNG chunk");
    const expectedCrc = view.getUint32(dataEnd);
    if (crc32(bytes, at + 4, dataEnd) !== expectedCrc) throw new Error("bad PNG checksum");
    if (type === "IHDR") {
      if (len !== 13) throw new Error("bad PNG header");
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      if (bytes[dataStart + 10] !== 0 || bytes[dataStart + 11] !== 0) throw new Error("unsupported PNG compression");
      interlace = bytes[dataStart + 12]!;
    } else if (type === "PLTE") {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      trns = bytes.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idat.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    at = dataEnd + 4;
  }
  const channels = CHANNELS[colorType];
  if (!width || !height || width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS || !channels || (interlace !== 0 && interlace !== 1)) {
    throw new Error("unsupported PNG dimensions or format");
  }
  const totalIdat = idat.reduce((n, p) => n + p.length, 0);
  const packed = new Uint8Array(totalIdat);
  let pos = 0;
  for (const part of idat) {
    packed.set(part, pos);
    pos += part.length;
  }
  const passes = interlace === 0 ? [[width, height] as const] : ADAM7.map(([x0, y0, dx, dy]) => [Math.ceil((width - x0) / dx), Math.ceil((height - y0) / dy)] as const).filter(([w, h]) => w > 0 && h > 0);
  const raw = inflateExactly(packed, passes.reduce((n, [w, h]) => n + h * (1 + Math.ceil((w * channels * bitDepth) / 8)), 0));
  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const rgba = new Uint8Array(width * height * 4);
  if (interlace === 0) {
    const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
    const { data } = unfilter(raw, width, height, bpp, rowBytes, 0);
    for (let y = 0; y < height; y++) {
      writeRgbaRow(data, y * rowBytes, width, colorType, bitDepth, palette, trns, (x, r, g, b, a) => {
        const i = (y * width + x) * 4;
        rgba[i] = r;
        rgba[i + 1] = g;
        rgba[i + 2] = b;
        rgba[i + 3] = a;
      });
    }
  } else {
    let offset = 0;
    for (const [x0, y0, dx, dy] of ADAM7) {
      const pw = Math.ceil((width - x0) / dx);
      const ph = Math.ceil((height - y0) / dy);
      if (pw <= 0 || ph <= 0) continue;
      const rowBytes = Math.ceil((pw * channels * bitDepth) / 8);
      const res = unfilter(raw, pw, ph, bpp, rowBytes, offset);
      offset = res.next;
      for (let py = 0; py < ph; py++) {
        writeRgbaRow(res.data, py * rowBytes, pw, colorType, bitDepth, palette, trns, (px, r, g, b, a) => {
          const i = ((y0 + py * dy) * width + (x0 + px * dx)) * 4;
          rgba[i] = r;
          rgba[i + 1] = g;
          rgba[i + 2] = b;
          rgba[i + 3] = a;
        });
      }
    }
  }
  return { width, height, rgba };
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

/** The Sub filter on every row. Fixed, so the same pixels always give the same bytes. */
function filterRows(rgba: Uint8Array, width: number, rows: number): Uint8Array {
  const rowBytes = width * 4;
  const out = new Uint8Array(rows * (1 + rowBytes));
  for (let y = 0; y < rows; y++) {
    const dst = y * (1 + rowBytes);
    const src = y * rowBytes;
    out[dst] = 1;
    for (let i = 0; i < 4; i++) out[dst + 1 + i] = rgba[src + i]!;
    for (let i = 4; i < rowBytes; i++) out[dst + 1 + i] = (rgba[src + i]! - rgba[src + i - 4]!) & 0xff;
  }
  return out;
}

/** The whole file around image data that is packed already. */
function pngOf(width: number, height: number, idat: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width);
  iv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return concatBytes(SIG, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array()));
}

/** Deterministic lossless 8-bit RGBA PNG encoder. Identical pixels always yield identical bytes. */
export function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || rgba.length !== width * height * 4) {
    throw new Error("invalid RGBA buffer for PNG encoding");
  }
  return pngOf(width, height, zlibSync(filterRows(rgba, width, height), { level: 1 }));
}

/**
 * The pixels of one square. Only the form `encodePng` writes is taken: 8-bit
 * RGBA in IHDR, IDAT and IEND, nothing else. A browser draws such a file
 * exactly as it is read here. Other chunks could change what the client sees
 * (an animation, a gamma, a colour profile) without changing what it gets.
 */
export function decodeSquare(bytes: Uint8Array, width: number, height: number): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  const order: string[] = [];
  while (at + 12 <= bytes.length) {
    order.push(String.fromCharCode(...bytes.subarray(at + 4, at + 8)));
    at += 12 + view.getUint32(at);
  }
  if (at !== bytes.length || !/^IHDR( IDAT)+ IEND$/.test(order.join(" "))) throw new Error("this square is not a plain PNG");
  if (view.getUint32(16) !== width || view.getUint32(20) !== height || bytes[24] !== 8 || bytes[25] !== 6 || bytes[28] !== 0) throw new Error("this square has the wrong size or format");
  return decodePng(bytes).rgba;
}

/**
 * Puts the squares back together into one lossless PNG, the same bytes on every
 * device. One row of squares is in memory at a time, never the whole picture.
 */
export function assemblePng(grid: PictureGrid, squares: Uint8Array[]): Uint8Array {
  if (squares.length !== grid.cols * grid.rows) throw new Error("wrong number of picture squares");
  if (grid.width * grid.height > MAX_PIXELS) throw new Error("picture is too large to assemble");
  const packed: Uint8Array[] = [];
  const zip = new Zlib({ level: 1 }, (part) => void packed.push(part));
  for (let row = 0; row < grid.rows; row++) {
    const high = squareBox(grid, row * grid.cols).h;
    const band = new Uint8Array(grid.width * high * 4);
    for (let col = 0; col < grid.cols; col++) {
      const n = row * grid.cols + col;
      const { x, w, h } = squareBox(grid, n);
      const rgba = decodeSquare(squares[n]!, w, h);
      for (let r = 0; r < h; r++) band.set(rgba.subarray(r * w * 4, (r + 1) * w * 4), (r * grid.width + x) * 4);
    }
    zip.push(filterRows(band, grid.width, high), row === grid.rows - 1);
  }
  return pngOf(grid.width, grid.height, concatBytes(...packed));
}

/** Cuts an RGBA picture into lossless PNG squares whose assembly reproduces every pixel. Null when they would take more than one delivery holds. */
export function cutPngGrid(
  width: number,
  height: number,
  rgba: Uint8Array,
  target = 40,
): { grid: PictureGrid; type: "image/png"; labels: string[]; parts: Uint8Array[]; whole: true } | null {
  if (width < 2 || height < 2 || width * height > MAX_PIXELS || rgba.length !== width * height * 4) return null;
  let rows = Math.max(1, Math.min(12, height, Math.round(Math.sqrt((target * height) / width))));
  let cols = Math.max(1, Math.min(12, width, Math.round(target / rows)));
  while (cols * rows > PARCEL_MAX_SAMPLES) {
    if (cols >= rows && cols > 1) cols--;
    else rows--;
  }
  if (cols * rows < PARCEL_FREE_SAMPLES + 1) {
    // Small pictures still split cleanly when at least six pixels exist.
    rows = Math.min(height, Math.max(1, Math.floor(Math.sqrt(Math.min(target, width * height)))));
    cols = Math.min(width, Math.max(1, Math.floor(Math.min(PARCEL_MAX_SAMPLES, target) / rows)));
  }
  if (cols * rows < PARCEL_FREE_SAMPLES + 1) return null;
  const grid: PictureGrid = { cols, rows, width, height };
  const parts: Uint8Array[] = [];
  let bytes = 0;
  for (let n = 0; n < cols * rows; n++) {
    const { x, y, w, h } = squareBox(grid, n);
    const tile = new Uint8Array(w * h * 4);
    for (let r = 0; r < h; r++) {
      const src = ((y + r) * width + x) * 4;
      tile.set(rgba.subarray(src, src + w * 4), r * w * 4);
    }
    parts.push(encodePng(w, h, tile));
    bytes += parts[n]!.length;
    if (bytes > PARCEL_MAX_FILE_BYTES) return null;
  }
  return { grid, type: "image/png", labels: parts.map(() => ""), parts, whole: true };
}

/** What a PNG may carry besides its pixels without anything getting lost when only the pixels are kept. */
const SPARE_CHUNKS = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND", "sRGB", "cHRM", "bKGD", "hIST", "sBIT", "tEXt", "zTXt", "iTXt", "tIME"]);
/** 72 and 96 dots per inch in pixels per metre: what programs write when nobody chose a print size. */
const SCREEN_DENSITY = new Set([0, 1, 2834, 2835, 3779, 3780]);

/** Whether the pixels are all there is: no colour profile, no 16 bits, no print size, no animation. */
function onlyPixels(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[24] === 16) return false;
  for (let at = 8; at + 12 <= bytes.length; at += 12 + view.getUint32(at)) {
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (type === "gAMA" ? view.getUint32(at + 8) !== 45_455 : type === "pHYs" ? !SCREEN_DENSITY.has(view.getUint32(at + 8)) : !SPARE_CHUNKS.has(type)) return false;
  }
  return true;
}

/** Cuts a PNG file into lossless squares that are the picture itself. Null for anything else, one that is too large, and one that carries more than its pixels. */
export function cutPng(pngBytes: Uint8Array, target = 40): ReturnType<typeof cutPngGrid> {
  if (!onlyPixels(pngBytes)) return null;
  let picture: DecodedPng;
  try {
    picture = decodePng(pngBytes);
  } catch {
    return null;
  }
  const { width, height, rgba } = picture;
  return cutPngGrid(width, height, rgba, target);
}

/** Chance that `picks` distinct choices out of `total` parts hit at least one of `bad` spoiled parts: 1 - C(total-bad, picks)/C(total, picks). */
export function detectionChance(total: number, bad: number, picks = PARCEL_FREE_SAMPLES): number {
  if (bad <= 0 || picks <= 0 || total <= 0) return 0;
  if (bad > total - picks) return 1;
  let miss = 1;
  for (let i = 0; i < picks; i++) miss *= (total - bad - i) / (total - i);
  return 1 - miss;
}
