/** Samples of a PDF, and the blurred look at a PDF or a film. */
import { blurred, type Work } from "./preview";
import { cutPdf } from "./pdfPages";

const FRAME_WIDTH = 1_280;
const FILM_WAIT_MS = 15_000;

const once = (on: HTMLVideoElement, event: string) =>
  new Promise<void>((done, fail) => {
    const t = setTimeout(() => fail(new Error("this film cannot be read here")), FILM_WAIT_MS);
    on.addEventListener(event, () => (clearTimeout(t), done()), { once: true });
    on.addEventListener("error", () => (clearTimeout(t), fail(new Error("this film cannot be read here"))), { once: true });
  });

/** A picture from the middle of a film. */
async function middle(file: File): Promise<HTMLCanvasElement | null> {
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
    const there = once(film, "seeked");
    film.currentTime = film.duration / 2;
    await there;
    const scale = Math.min(1, FRAME_WIDTH / film.videoWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(film.videoWidth * scale);
    canvas.height = Math.round(film.videoHeight * scale);
    canvas.getContext("2d")!.drawImage(film, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    film.removeAttribute("src");
    URL.revokeObjectURL(url);
  }
}

export const isPdf = (file: File): boolean => file.type === "application/pdf" || /\.pdf$/i.test(file.name);

/** The blurred look at a film; null for every other file and for a film this browser cannot play. */
export async function filmPreview(file: File): Promise<Work["preview"]> {
  if (!file.type.startsWith("video/")) return null;
  const canvas = await middle(file).catch(() => null);
  return canvas && blurred(canvas);
}

/** Null for a file that is no PDF. */
export async function pdfWork(file: File): Promise<Work | null> {
  if (!isPdf(file)) return null;
  const { first, ...cut } = await cutPdf(new Uint8Array(await file.arrayBuffer()));
  return { preview: await blurred(first), samples: cut.labels && { grid: null, type: "application/pdf", labels: cut.labels, parts: [], pieces: cut.pieces } };
}
