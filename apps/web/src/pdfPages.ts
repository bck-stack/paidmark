/**
 * Pages of a PDF, drawn from nothing but some pieces of the file.
 *
 * The reader asks for the bytes it needs as it goes. While a studio prepares
 * its file, this writes down which pieces of 4 KB one page takes. The client's
 * device draws the same page from exactly these pieces. When the reader asks
 * for one that is not open, the page is not what was promised.
 */
import { PIECE, runsOfPieces, type PartOfFile } from "@paidmark/sdk/browser";

const PAGE_WIDTH = 1_100;

interface Page {
  pages: number;
  /** Null when only the pieces were asked for. */
  canvas: HTMLCanvasElement | null;
  used: Set<number>;
  /** Pieces the page needed and did not have. */
  missing: number;
}

const reader = async () => {
  const [pdf, worker] = await Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")]);
  pdf.GlobalWorkerOptions.workerSrc = worker.default;
  return pdf;
};

/** Reads page `n` (from 0) and, with `draw`, paints it. */
export async function readPage(f: PartOfFile, n: number, draw: boolean): Promise<Page> {
  const { getDocument, PDFDataRangeTransport } = await reader();
  const used = new Set<number>();
  let missing = 0;
  const range = new PDFDataRangeTransport(f.bytes.length, null);
  range.requestDataRange = (from: number, to: number) => {
    for (let p = Math.floor(from / PIECE); p * PIECE < to; p++) {
      used.add(p);
      if (!f.open.has(p)) missing++;
    }
    const bytes = f.bytes.slice(from, to);
    queueMicrotask(() => range.onDataRange(from, bytes));
  };
  // Own fonts only: a page looks the same on every device, or says what it lacks.
  const loading = getDocument({ range, rangeChunkSize: PIECE, disableAutoFetch: true, disableStream: true, verbosity: 0 });
  try {
    const pdf = await loading.promise;
    const page = await pdf.getPage(n + 1);
    if (!draw) {
      await page.getOperatorList();
      return { pages: pdf.numPages, canvas: null, used, missing };
    }
    const viewport = page.getViewport({ scale: PAGE_WIDTH / page.getViewport({ scale: 1 }).width });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    await page.render({ canvas, viewport, background: "#ffffff" }).promise;
    return { pages: pdf.numPages, canvas, used, missing };
  } finally {
    void loading.destroy();
  }
}

export const wholeFile = (bytes: Uint8Array): PartOfFile => ({ bytes, open: new Set(Array.from({ length: Math.ceil(bytes.length / PIECE) }, (_, i) => i)) });

/** `n` numbers from 0 to `of` - 1, evenly apart. */
const spread = (n: number, of: number): number[] => Array.from({ length: Math.min(n, of) }, (_, i) => (of <= n ? i : Math.floor((i * of) / n)));

const MAX_PAGES = 60;
/** What the slip may spend on naming pieces. */
const MAX_NUMBERS = 9_000;

export const pageLabel = (n: number): string => `Page ${n + 1}`;

/** Which pages of a document are its samples. The client's device counts again. */
export const samplePages = (pages: number, samples = Math.min(pages, MAX_PAGES)): number[] => spread(samples, pages);

/** The pages of a PDF as samples, each with the pieces it is drawn from. Null for a document of one page. */
export async function cutPdf(bytes: Uint8Array): Promise<{ first: HTMLCanvasElement; labels: string[]; pieces: number[][] } | { first: HTMLCanvasElement; labels: null }> {
  const f = wholeFile(bytes);
  const first = await readPage(f, 0, true);
  if (first.pages > 1) {
    for (let samples = Math.min(first.pages, MAX_PAGES); samples > 1; samples = Math.floor(samples / 2)) {
      const pages = samplePages(first.pages, samples);
      const pieces: number[][] = [];
      for (const n of pages) pieces.push(runsOfPieces((await readPage(f, n, false)).used));
      if (pieces.reduce((sum, r) => sum + r.length, 0) <= MAX_NUMBERS) return { first: first.canvas!, labels: pages.map(pageLabel), pieces };
    }
  }
  return { first: first.canvas!, labels: null };
}

/** Page sample `n` of a delivery, drawn from its open pieces. A text says why it is not what was promised. */
export async function pageSample(f: PartOfFile, labels: readonly string[], n: number): Promise<HTMLCanvasElement | string> {
  const page = Number(/^Page (\d+)$/.exec(labels[n] ?? "")?.[1] ?? 0) - 1;
  const odd = `${labels[n] ?? `part ${n + 1}`} is not a page of the locked document`;
  if (page < 0) return odd;
  try {
    const got = await readPage(f, page, true);
    if (got.missing > 0 || samplePages(got.pages, labels.length)[n] !== page) return odd;
    return got.canvas!;
  } catch {
    return odd;
  }
}
