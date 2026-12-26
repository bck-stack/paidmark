import { useEffect, useRef, useState } from "react";
import { PARCEL_FREE_SAMPLES, base64UrlDecode, isWav, openSample, partProblem, squareBox, type ParcelSamples, type ParcelSlip, type PictureGrid } from "@paidmark/sdk/browser";
import { api, type OpenSamples } from "../api";
import { piecesOf } from "../lockedFile";
import { downloadBytes } from "../receipts";
import { isTelegramMiniApp } from "../telegramWebApp";
import { ErrorNote } from "./ui";

/** How often the page looks for the answer of a studio that keeps its key. */
const LOOK_AGAIN_MS = 5_000;

/** A sample as this device opened it: a picture or a sound behind an address, or text. */
interface Shown {
  n: number;
  url: string | null;
  text: string | null;
  mediaKind: "image" | "audio" | "binary" | null;
  rawBytes?: Uint8Array;
}

function inspectRawSample(bytes: Uint8Array): { text: string | null; blobType: string | null; mediaKind: Shown["mediaKind"] } {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { text: null, blobType: "image/png", mediaKind: "image" };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { text: null, blobType: "image/jpeg", mediaKind: "image" };
  }
  if (isWav(bytes)) {
    return { text: null, blobType: "audio/wav", mediaKind: "audio" };
  }
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!decoded.includes("\u0000")) {
      const shown = decoded.length > 12_000 ? `${decoded.slice(0, 12_000)}\n[showing first 12,000 characters of ${bytes.length} bytes]` : decoded;
      return { text: shown, blobType: null, mediaKind: null };
    }
  } catch {
    // binary inner file
  }
  const hex = Array.from(bytes.subarray(0, 256), (b) => b.toString(16).padStart(2, "0"));
  const rows = Array.from({ length: Math.ceil(hex.length / 16) }, (_, i) => hex.slice(i * 16, i * 16 + 16).join(" "));
  return { text: `${bytes.length} bytes (binary file). First bytes:\n${rows.join("\n")}`, blobType: null, mediaKind: "binary" };
}

export type SampleState = "open" | "waiting" | "busy" | "free" | "shut";

export const sampleName = (s: Pick<ParcelSamples, "grid" | "labels">, n: number): string => (s.grid ? `square ${n + 1}` : s.labels[n] || `part ${n + 1}`);

export const NONE_YET: number[] = [];

/**
 * The locked work in parts. The client opens a few of its own choice. Each one
 * arrives sealed, is opened on this device and has to be what the studio put
 * on the ledger before it could know the choice.
 */
export function SamplePicker({ id, slip, samples, label, preview, start, first = NONE_YET, onWrong }: { id: number; slip: ParcelSlip; samples: ParcelSamples; label: string; preview: string | null; start: OpenSamples; first?: number[]; onWrong: (problem: string) => void }) {
  const [state, setState] = useState(start);
  const [shown, setShown] = useState<Shown[]>([]);
  const [big, setBig] = useState<number | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  // Tapped while another one was still opening; they follow in the order they were tapped.
  const [queue, setQueue] = useState<number[]>([]);
  const [error, setError] = useState<string | null>(null);
  const urls = useRef<string[]>([]);
  const index = slip.milestone;
  const chosen = (s: OpenSamples) => s.opened.length + s.waiting.length;
  useEffect(() => setState((s) => (chosen(start) > chosen(s) || start.opened.length > s.opened.length ? start : s)), [start]);
  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), []);

  // Everything the server names as open is opened here once more, against the ledger.
  useEffect(() => {
    let live = true;
    const missing = state.opened.filter((o) => !shown.some((s) => s.n === o.n));
    if (!missing.length) return;
    void piecesOf(id, slip).then(
      (leaves) => {
        const next: Shown[] = [];
        for (const { n, sealed, keys } of missing) {
          const bytes = openSample(slip, leaves, n, base64UrlDecode(sealed), keys);
          if (!live) return;
          if (!bytes) return onWrong(`${sampleName(samples, n)} is not the one the studio fixed before you chose`);
          const odd = partProblem(slip, n, bytes);
          if (odd) return onWrong(odd);
          if (samples.type === "application/octet-stream") {
            const inspected = inspectRawSample(bytes);
            const url = inspected.blobType ? URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: inspected.blobType })) : null;
            if (url) urls.current.push(url);
            next.push({ n, url, text: inspected.text, mediaKind: inspected.mediaKind, rawBytes: bytes });
          } else {
            const text = samples.type === "text/plain" ? new TextDecoder().decode(bytes) : null;
            const url = text === null ? URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: samples.type })) : null;
            if (url) urls.current.push(url);
            next.push({ n, url, text, mediaKind: samples.type.startsWith("audio/") ? "audio" : text === null ? "image" : null });
          }
        }
        setShown((s) => [...s, ...next]);
        setBig(next.at(-1)!.n);
        setBusy(null);
      },
      (e: unknown) => {
        if (!live) return;
        setError(e instanceof Error ? e.message : String(e));
        setBusy(null);
      },
    );
    return () => {
      live = false;
    };
  }, [id, slip, samples, state, shown, onWrong]);

  // A studio that keeps the key answers from its own device.
  const waiting = state.waiting.length > 0;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => {
      if (document.hidden) return;
      void api.parcels(id).then(({ parcels }) => {
        const v = parcels.find((p) => p.milestone === index);
        if (v && !v.locked && v.samples) setState(v.samples);
      }, () => undefined);
    }, LOOK_AGAIN_MS);
    return () => clearInterval(t);
  }, [id, index, waiting]);

  const tap = async (n: number) => {
    if (shown.some((s) => s.n === n)) return setBig(n);
    if (state.left === 0 || busy === n || state.waiting.includes(n)) return;
    if (busy !== null) return setQueue((q) => (q.includes(n) || q.length >= state.left - (state.opened.some((o) => o.n === busy) ? 0 : 1) ? q : [...q, n]));
    setBusy(n);
    setError(null);
    try {
      const next = await api.openSample(id, index, n);
      setState(next);
      if (next.waiting.includes(n)) setBusy(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(null);
      setQueue([]);
    }
  };
  useEffect(() => {
    if (busy !== null || !queue.length) return;
    setQueue(queue.slice(1));
    void tap(queue[0]!);
  });

  const tapped = useRef(false);
  useEffect(() => {
    if (!first.length || tapped.current) return;
    tapped.current = true;
    setQueue(first.filter((n) => !start.opened.some((o) => o.n === n)).slice(0, start.left));
  });

  const look = shown.find((s) => s.n === big) ?? null;
  const thing = samples.grid ? "square" : "part";
  const free = Math.min(PARCEL_FREE_SAMPLES, samples.sizes.length);
  const stateOf = (n: number): SampleState => (shown.some((s) => s.n === n) ? "open" : state.waiting.includes(n) ? "waiting" : busy === n || queue.includes(n) ? "busy" : state.left > 0 ? "free" : "shut");
  return (
    <div data-testid={`samples-${index}`}>
      <p className="mb-2 text-[13px]" data-testid={`samples-left-${index}`}>
        {state.left === PARCEL_FREE_SAMPLES ? (
          <>
            The finished work is here, locked. <strong>{samples.grid ? "Tap" : "Open"} any {free} {thing}s</strong> to see them as they are.
          </>
        ) : state.left > 0 ? (
          <>
            <strong>{state.left} more</strong> {state.left === 1 ? thing : `${thing}s`} to open. Choose where it matters to you.
          </>
        ) : (
          `Those were your ${thing}s. The rest opens when you approve.`
        )}
      </p>
      {samples.grid ? (
        <LockedPicture grid={samples.grid} preview={preview} label={label} index={index} shown={shown} big={big} stateOf={stateOf} onTap={(n) => void tap(n)} />
      ) : (
        <>
          {preview && <img src={preview} alt={`Preview of ${label}`} className="mb-3 w-full max-w-[420px] rounded-lg border border-line" data-testid="parcel-preview" />}
          <ul className="flex max-h-[220px] flex-wrap gap-1.5 overflow-y-auto rounded-lg border border-line bg-paper p-2">
            {samples.labels.map((text, n) => {
              const s = stateOf(n);
              return (
                <li key={n} className="max-w-full">
                  <button
                    type="button"
                    onClick={() => void tap(n)}
                    disabled={s === "shut"}
                    aria-label={s === "open" ? `${text}, open` : `Open ${text}`}
                    className={`max-w-full rounded-md border px-2 py-1 text-left text-[12px] break-anywhere ${s === "open" ? (big === n ? "border-cobalt bg-cobalt text-white" : "border-cobalt bg-white text-cobalt") : s === "waiting" || s === "busy" ? "animate-pulse border-line bg-white" : s === "free" ? "border-line bg-white hover:border-ink" : "border-line text-ink-faint"}`}
                    data-testid={`sample-${index}-${n}`}
                  >
                    {text || `Part ${n + 1}`}
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {waiting && (
        <p className="mt-2 text-[12px] text-ink-soft" data-testid={`samples-waiting-${index}`}>
          The studio keeps the key of this file on its own device. That device opens your choice as soon as it is online.
        </p>
      )}
      {look && (
        <figure className={`mt-3 ${samples.grid ? "flex items-start gap-3" : ""}`} data-testid={`sample-big-${index}`}>
          {look.text !== null ? (
            <pre className="mono max-h-[300px] w-full overflow-auto rounded-lg border border-line bg-white p-3 text-[12px] leading-relaxed whitespace-pre-wrap break-anywhere">{look.text}</pre>
          ) : look.mediaKind === "audio" ? (
            <audio controls src={look.url!} className="w-full" aria-label={sampleName(samples, look.n)} />
          ) : (
            <img src={look.url!} alt={`${sampleName(samples, look.n)} of ${label}, full size`} className={`rounded-lg border border-line ${samples.grid ? "max-w-[55%] shrink-0" : "w-full"}`} style={samples.grid ? { width: squareBox(samples.grid, look.n).w } : undefined} />
          )}
          <figcaption className={`min-w-0 text-[12px] text-ink-soft ${samples.grid ? "" : "mt-1.5"}`}>
            <span className="font-semibold text-forest">Checked on this device.</span> The studio fixed every {thing} on the ledger before you chose this one.
            {look.rawBytes && !isTelegramMiniApp() && (
              <button
                type="button"
                className="ml-2 underline hover:text-ink"
                onClick={() => downloadBytes(sampleName(samples, look.n).split("/").pop() || "sample.bin", "application/octet-stream", look.rawBytes!)}
              >
                Save opened file
              </button>
            )}
          </figcaption>
        </figure>
      )}
      <ErrorNote error={error} />
    </div>
  );
}

/** The blurred picture with its squares; an open one lies on it at its place. */
export function LockedPicture({ grid, preview, label, index, shown = [], big = null, stateOf, onTap }: { grid: PictureGrid; preview: string | null; label: string; index: number; shown?: Shown[]; big?: number | null; stateOf: (n: number) => SampleState; onTap: (n: number) => void }) {
  return (
    <div className="relative w-full overflow-hidden rounded-lg border border-line bg-paper bg-cover" style={{ aspectRatio: `${grid.width} / ${grid.height}`, backgroundImage: preview ? `url(${preview})` : undefined }}>
      {Array.from({ length: grid.cols * grid.rows }, (_, n) => {
        const { x, y, w, h } = squareBox(grid, n);
        const image = shown.find((s) => s.n === n)?.url;
        const s = stateOf(n);
        return (
          <button
            key={n}
            type="button"
            onClick={() => onTap(n)}
            disabled={s === "shut"}
            aria-label={image ? `Square ${n + 1}, open` : `Open square ${n + 1} of ${label}`}
            className={`absolute bg-cover ${image ? `z-10 outline-2 ${big === n ? "outline-cobalt" : "outline-white"}` : `border border-white/25 ${s === "busy" || s === "waiting" ? "animate-pulse bg-white/60" : s === "free" ? "hover:bg-white/35" : ""}`}`}
            style={{ left: `${(100 * x) / grid.width}%`, top: `${(100 * y) / grid.height}%`, width: `${(100 * w) / grid.width}%`, height: `${(100 * h) / grid.height}%`, backgroundImage: image ? `url(${image})` : undefined }}
            data-testid={`sample-${index}-${n}`}
          />
        );
      })}
    </div>
  );
}
