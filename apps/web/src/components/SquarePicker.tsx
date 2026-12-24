import { useEffect, useState } from "react";
import { PARCEL_FREE_SQUARES, base64UrlDecode, sha256HexOf, squareBox, type SquareGrid } from "@paidmark/sdk/browser";
import { api, type OpenSquares } from "../api";
import { ErrorNote } from "./ui";

export const bytesOfDataUrl = (url: string): Uint8Array => base64UrlDecode(url.slice(url.indexOf(",") + 1).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));

/** The first opened square that is not the one the studio fixed, or null. */
export async function wrongSquare(grid: SquareGrid, open: OpenSquares): Promise<number | null> {
  for (const { n, image } of open.opened) if ((await sha256HexOf(bytesOfDataUrl(image))) !== grid.hashes[n]) return n;
  return null;
}

/**
 * The locked picture. The client taps squares of its own choice; each opens at
 * full size and is compared with the hash the studio put on the ledger before
 * it could know the choice.
 */
export function SquarePicker({ id, index, label, grid, preview, start, onWrong }: { id: number; index: number; label: string; grid: SquareGrid; preview: string | null; start: OpenSquares; onWrong: (problem: string) => void }) {
  const [open, setOpen] = useState(start);
  const [big, setBig] = useState<number | null>(start.opened.at(-1)?.n ?? null);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setOpen((o) => (start.opened.length > o.opened.length ? start : o)), [start]);

  const tap = async (n: number) => {
    if (open.opened.some((s) => s.n === n)) return setBig(n);
    if (open.left === 0 || busy !== null) return;
    setBusy(n);
    setError(null);
    try {
      const next = await api.openSquare(id, index, n);
      const wrong = await wrongSquare(grid, next);
      if (wrong !== null) return onWrong(`square ${wrong + 1} is not the one the studio fixed before you chose`);
      setOpen(next);
      setBig(n);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const shown = open.opened.find((s) => s.n === big);
  const side = big === null ? null : squareBox(grid, big);
  return (
    <div data-testid={`squares-${index}`}>
      <p className="mb-2 text-[13px]" data-testid={`squares-left-${index}`}>
        {open.left === PARCEL_FREE_SQUARES ? (
          <>
            The finished work is here, locked. <strong>Tap any {PARCEL_FREE_SQUARES} squares</strong> to see them as they are.
          </>
        ) : open.left > 0 ? (
          <>
            <strong>{open.left} more</strong> {open.left === 1 ? "square" : "squares"} to open. Tap where it matters to you.
          </>
        ) : (
          "Those were your squares. The rest opens when you approve."
        )}
      </p>
      <div className="relative w-full overflow-hidden rounded-lg border border-line bg-paper bg-cover" style={{ aspectRatio: `${grid.width} / ${grid.height}`, backgroundImage: preview ? `url(${preview})` : undefined }}>
        {grid.hashes.map((_, n) => {
          const { x, y, w, h } = squareBox(grid, n);
          const image = open.opened.find((s) => s.n === n)?.image;
          return (
            <button
              key={n}
              type="button"
              onClick={() => void tap(n)}
              disabled={!image && (open.left === 0 || busy !== null)}
              aria-label={image ? `Square ${n + 1}, open` : `Open square ${n + 1} of ${label}`}
              className={`absolute bg-cover ${image ? `z-10 outline-2 ${big === n ? "outline-cobalt" : "outline-white"}` : `border border-white/25 ${busy === n ? "animate-pulse bg-white/60" : open.left > 0 ? "hover:bg-white/35" : ""}`}`}
              style={{ left: `${(100 * x) / grid.width}%`, top: `${(100 * y) / grid.height}%`, width: `${(100 * w) / grid.width}%`, height: `${(100 * h) / grid.height}%`, backgroundImage: image ? `url(${image})` : undefined }}
              data-testid={`square-${index}-${n}`}
            />
          );
        })}
      </div>
      {shown && side && (
        <figure className="mt-3 flex items-start gap-3" data-testid={`square-big-${index}`}>
          <img src={shown.image} alt={`Square ${shown.n + 1} of ${label}, full size`} className="max-w-[55%] shrink-0 rounded-lg border border-line" style={{ width: side.w }} />
          <figcaption className="min-w-0 text-[12px] text-ink-soft">
            <span className="block font-semibold text-forest">Checked on this device</span>
            The studio put the hash of every square on the ledger before you chose this one.
          </figcaption>
        </figure>
      )}
      <ErrorNote error={error} />
    </div>
  );
}
