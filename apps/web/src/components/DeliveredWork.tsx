import { useCallback, useEffect, useState } from "react";
import { parcelHash, sha256HexOf, slipProblem, type ParcelSlip } from "@paidmark/sdk/browser";
import { api, type ParcelView } from "../api";
import { linkSecret } from "../clientLink";
import { sha256Hex } from "../fileHash";
import { openFile, sealedFile } from "../lockedFile";
import { downloadBytes } from "../receipts";
import { fileSize } from "./DeliverPanel";
import { SquarePicker, bytesOfDataUrl, wrongSquare } from "./SquarePicker";
import { Button, ErrorNote } from "./ui";

/** Compares what the server showed with the hash the studio put on the ledger. */
export async function viewProblem(view: ParcelView & { locked: false }, ledgerHash: string | null, keyHash: string | null): Promise<string | null> {
  const malformed = slipProblem(view.slip);
  if (malformed) return malformed;
  if ((await parcelHash(view.slip)) !== ledgerHash) return "this is not the delivery whose hash is on the ledger";
  if (keyHash && keyHash !== view.slip.key) return "the contract waits for another key than the one of this file";
  if ((view.preview ? await sha256HexOf(bytesOfDataUrl(view.preview)) : null) !== view.slip.preview) return "the preview is not the one the studio signed";
  const wrong = view.slip.squares && view.squares ? await wrongSquare(view.slip.squares, view.squares) : null;
  return wrong === null ? null : `square ${wrong + 1} is not the one the studio fixed before you chose`;
}

/** The opened file on the page: a picture shows itself, and everything can be saved. */
function PaidFile({ id, slip, label, preview, fileKey }: { id: number; slip: ParcelSlip; label: string; preview: string | null; fileKey: string | null }) {
  const [file, setFile] = useState<Uint8Array | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [clear, setClear] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    let live = true;
    let made: string | null = null;
    setError(null);
    openFile(id, slip, fileKey).then(
      (f) => {
        if (!live) return;
        setFile(f);
        if (slip.type.startsWith("image/")) setUrl((made = URL.createObjectURL(new Blob([new Uint8Array(f)], { type: slip.type }))));
      },
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [id, slip.sealed, fileKey, tries]);

  return (
    <div>
      {slip.type.startsWith("image/") && (url || preview) && (
        <div className="relative mb-2 w-full overflow-hidden rounded-lg border border-line bg-paper bg-cover" style={{ backgroundImage: preview ? `url(${preview})` : undefined, aspectRatio: slip.squares ? `${slip.squares.width} / ${slip.squares.height}` : undefined }}>
          {url && <img src={url} alt={`${label}, the finished work`} onLoad={() => setClear(true)} className={`w-full transition-opacity duration-1000 ${clear ? "opacity-100" : "opacity-0"}`} data-testid={`parcel-open-${slip.milestone}`} />}
        </div>
      )}
      <p className="text-[13px] font-semibold break-anywhere">
        {slip.name} <span className="font-normal text-ink-faint">({fileSize(slip.size)})</span>
      </p>
      {file ? (
        <div className="mt-2 space-y-1.5">
          <p className="text-[12px] text-ink-soft" data-testid={`parcel-opened-by-${slip.milestone}`}>
            {fileKey ? "The payment itself carried the key to this file. It was opened here, on your device." : "Opened here, on your device."} It is the file the studio signed for before you paid.
          </p>
          <Button
            variant="cobalt"
            onClick={() => {
              downloadBytes(slip.name, slip.type, file);
              setSaved(true);
            }}
            testId={`parcel-save-${slip.milestone}`}
          >
            Save my file
          </Button>
          {saved && <p className="text-[12px] text-forest" data-testid={`parcel-saved-${slip.milestone}`}>Saved.</p>}
        </div>
      ) : (
        !error && <p className="mt-0.5 text-[12px] text-ink-soft">Opening your file...</p>
      )}
      <ErrorNote error={error} />
      {error && (
        <Button variant="secondary" className="mt-2" onClick={() => setTries((n) => n + 1)} testId={`parcel-retry-${slip.milestone}`}>
          Try again
        </Button>
      )}
    </div>
  );
}

/** What the client gets to see of one delivered milestone: a look at the locked work before paying, the file after. */
export function DeliveredWork({
  id,
  index,
  label,
  ledgerHash,
  keyHash = null,
  fileKey = null,
  released,
  justPaid = false,
  arbiter = false,
}: {
  id: number;
  index: number;
  label: string;
  ledgerHash: string | null;
  /** SHA-256 of the key, as the contract holds it. */
  keyHash?: string | null;
  /** The key, once the contract has published it with the payment. */
  fileKey?: string | null;
  released: boolean;
  /** The visitor's own approval opened it a moment ago: the page goes back up to it, since on a phone the button is far below. */
  justPaid?: boolean;
  arbiter?: boolean;
}) {
  const [view, setView] = useState<ParcelView | null>(null);
  const [looked, setLooked] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [here, setHere] = useState(false);
  const comeUp = useCallback((card: HTMLDivElement | null) => {
    if (!card || !justPaid) return;
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    card.scrollIntoView?.({ behavior: calm ? "auto" : "smooth", block: "start" });
  }, [justPaid]);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The hash is on the ledger a moment before the file is here.
    const read = async (tries: number) => {
      try {
        const v = (await api.parcels(id)).parcels.find((p) => p.milestone === index) ?? null;
        const wrong = v && !v.locked ? await viewProblem(v, ledgerHash, keyHash) : null;
        if (!live) return;
        setView(v);
        setProblem(wrong);
        setLooked(true);
        if (!v && !released && tries > 0) timer = setTimeout(() => void read(tries - 1), 4_000);
        // With the locked file on this device, the approval opens it at once and without this server.
        if (v && !v.locked && !wrong && !released) void sealedFile(id, v.slip).then(() => live && setHere(true), () => undefined);
      } catch {
        // The card says what is on the ledger with or without the file.
      }
    };
    if (ledgerHash) void read(15);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [id, index, ledgerHash, keyHash, released]);

  if (!view) {
    if (!looked || released) return null;
    return (
      <p className="rounded-lg border border-line bg-paper p-3 text-[13px] text-ink-soft" data-testid={`parcel-none-${index}`}>
        The studio put the fingerprint of its work on the ledger, but no file is here. Approve only if you already have the work.
      </p>
    );
  }
  if (view.locked) {
    return (
      <p className="rounded-lg border border-line bg-paper p-3 text-[13px] text-ink-soft" data-testid={`parcel-locked-${index}`}>
        {linkSecret(id) ? `The link you opened is not the one for "${label}".` : `A file was handed in for "${label}".`} {arbiter ? "Ask one of the two sides for the link of this invoice to see it" : `Open the link that the studio sent with this delivery to ${released ? "get it" : "look at it"}`}.
      </p>
    );
  }
  const { slip } = view;
  if (problem) {
    return (
      <p className="rounded-lg border border-brick/40 bg-brick-wash p-3 text-[13px] font-semibold text-brick" data-testid={`parcel-problem-${index}`}>
        Do not approve this: {problem}.
      </p>
    );
  }
  return (
    <div ref={comeUp} className="scroll-mt-24 rounded-lg border border-line bg-white p-3" data-testid={`parcel-view-${index}`}>
      {released ? (
        <PaidFile id={id} slip={slip} label={label} preview={view.preview} fileKey={fileKey} />
      ) : (
        <>
          {slip.squares && view.squares ? (
            <SquarePicker id={id} index={index} label={label} grid={slip.squares} preview={view.preview} start={view.squares} onWrong={setProblem} />
          ) : (
            view.preview && <img src={view.preview} alt={`Preview of ${label}`} className="w-full max-w-[420px] rounded-lg border border-line" data-testid="parcel-preview" />
          )}
          <p className="mt-3 text-[13px] font-semibold break-anywhere">
            {slip.name} <span className="font-normal text-ink-faint">({fileSize(slip.size)})</span>
          </p>
          <p className="mt-0.5 text-[12px] text-ink-soft" data-testid={`parcel-note-${index}`}>
            {view.preview || slip.squares ? "" : "The studio added no preview; ask for one before you approve. "}
            {here ? "The whole file is on this device already, locked. " : ""}
            {keyHash ? "Your approval carries the key: the studio is paid and the file opens in the same transaction, or neither happens." : "It opens on this page as soon as you approve."}
          </p>
        </>
      )}
      {arbiter && <FileCheck fileHash={slip.file} />}
    </div>
  );
}

/** The arbiter gets the finished file from the studio by any way they like; this says whether it is the one it signed for. */
function FileCheck({ fileHash }: { fileHash: string }) {
  const [same, setSame] = useState<boolean | null>(null);
  return (
    <div className="mt-3 border-t border-line pt-3 text-[13px]" data-testid="arbiter-file-check">
      <label className="block">
        Ask the studio for the finished file, then choose it here to see whether it is the one that is locked. It stays on this device.
        <input type="file" className="mt-2 block w-full text-[12px]" onChange={(e) => { const f = e.target.files?.[0]; setSame(null); if (f) void sha256Hex(f).then((h) => setSame(h === fileHash)); }} data-testid="arbiter-file" />
      </label>
      {same !== null && (
        <p className={`mt-2 font-semibold ${same ? "text-forest" : "text-brick"}`} data-testid="arbiter-file-result">
          {same ? "This is the file the studio delivered." : "This is not the file the studio delivered."}
        </p>
      )}
    </div>
  );
}
