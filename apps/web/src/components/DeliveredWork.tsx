import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { assembleParts, base64UrlDecode, sha256HexOf, slipLedgerProblem, type ParcelSlip } from "@paidmark/sdk/browser";
import { api, type MilestoneReview, type ParcelView } from "../api";
import { linkSecret } from "../clientLink";
import { sha256Hex } from "../fileHash";
import { useAmount } from "../mode";
import { sealedFile } from "../lockedFile";
import { pct } from "../format";
import { awarded, splitAward, startOpening, useOpening, type Opening } from "../opening";
import { downloadBytes } from "../receipts";
import { prepareWork } from "../preview";
import { fileSize } from "./DeliverPanel";
import { NONE_YET, SamplePicker } from "./SamplePicker";
import { isTelegramMiniApp, openInBrowser } from "../telegramWebApp";
import { Button, ErrorNote, TxLink } from "./ui";

type OpenView = ParcelView & { locked: false };

const bytesOfDataUrl = (url: string): Uint8Array => base64UrlDecode(url.slice(url.indexOf(",") + 1));
const clock = (secs: string | undefined) => new Date(Number(secs ?? 0) * 1000).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const count = (n: number) => n.toLocaleString("en-US");

/** Compares what the server showed with the three hashes the studio put on the ledger. */
export async function viewProblem(view: OpenView, review: Pick<MilestoneReview, "file_hash" | "key_hash" | "pieces_root">): Promise<string | null> {
  const wrong = await slipLedgerProblem(view.slip, { fileHash: review.file_hash ?? null, keyHash: review.key_hash ?? null, piecesRoot: review.pieces_root ?? null });
  if (wrong) return wrong;
  return (view.preview ? await sha256HexOf(bytesOfDataUrl(view.preview)) : null) === view.slip.preview ? null : "the preview is not the one the studio signed";
}

/** What the page says about the money while the client's device opens and checks the file. */
function MoneyLine({ o, review, symbol }: { o: Opening; review: MilestoneReview; symbol: string }) {
  const money = useAmount();
  const undecided = awarded(review);
  const pieces = o.of ? `All ${count(o.of)} pieces are` : "Every piece is";
  if (o.step === "open") {
    if (o.money === "paid") {
      return (
        <>
          {pieces} what the studio promised. Your device told the contract, and the studio is paid. {o.txHash && <TxLink hash={o.txHash} />}
        </>
      );
    }
    if (o.money === "sending") return <>{pieces} what the studio promised. Your device tells the contract, which pays the studio now.</>;
    if (undecided) {
      const part = splitAward(review);
      const who = part === null ? "the studio" : `${pct(part)} to the studio and ${pct(10_000 - part)} back to you, as settled,`;
      return <>{pieces} what the studio promised. The contract pays {who} at {clock(review.award_ends_at)}.</>;
    }
    return <>{pieces} what the studio fixed before the payment. The file was opened here, on your device.</>;
  }
  if (o.step === "broken") {
    const which = `Piece ${count((o.badPiece ?? 0) + 1)} of ${count(o.of || (o.badPiece ?? 0) + 1)} is not what the studio promised.`;
    if (o.money === "returned") {
      return (
        <>
          {which} Your device sent it to the contract, the contract opened it and gave {money(o.returnedStroops ?? "0", 2)} {symbol} back to you. {o.txHash && <TxLink hash={o.txHash} />}
        </>
      );
    }
    return o.money === "sending" ? <>{which} Your device sends it to the contract, which opens it itself and gives the money back.</> : <>{which}</>;
  }
  if (o.step === "checking") return <>The key is here. Your device opens the file{o.of ? ` and checks piece ${count(o.done)} of ${count(o.of)}` : ""}.</>;
  if (o.step === "studio") return <>The money is set aside. The studio keeps the key on its own device, and the file opens as soon as that device answers. If no key comes by {clock(review.award_ends_at)}, the money goes back to you.</>;
  return <>The money is set aside for the studio. The key is on its way.</>;
}

/** The file after the approval: it opens here, piece by piece, and what this device finds decides about the money. */
function OpenedFile({ id, view, label, review, symbol, onMoney }: { id: number; view: OpenView; label: string; review: MilestoneReview; symbol: string; onMoney?: (o: Opening) => void }) {
  const { slip, preview } = view;
  const o = useOpening(id, slip.milestone);
  const [url, setUrl] = useState<string | null>(null);
  const [clear, setClear] = useState(false);
  const [saved, setSaved] = useState(false);
  const undecided = awarded(review);
  const job = useCallback(() => startOpening({ id, slip, fileKey: review.file_key ?? null, undecided, confirm: review.award_confirm ?? null }), [id, slip, review.file_key, undecided, review.award_confirm]);
  useEffect(() => {
    if (!o && !view.gone) job();
  }, [o, view.gone, job]);

  const file = o?.file ?? null;
  const loose = o?.loose ?? false;
  const picture = slip.type.startsWith("image/") && !loose;
  useEffect(() => {
    if (!file || !picture) return;
    const made = URL.createObjectURL(new Blob([new Uint8Array(file)], { type: slip.type }));
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [file, picture, slip.type]);

  // The parent reads the ledger again once the money has moved.
  const told = useRef(o?.money);
  useEffect(() => {
    if (!o || told.current === o.money) return;
    told.current = o.money;
    if (o.money === "paid" || o.money === "returned") onMoney?.(o);
  }, [o, onMoney]);

  const grid = slip.samples?.grid;
  const broken = o?.step === "broken";
  return (
    <div>
      {picture && (url || (preview && !view.gone)) && (
        <div className="relative mb-2 w-full overflow-hidden rounded-lg border border-line bg-paper bg-cover" style={{ backgroundImage: preview ? `url(${preview})` : undefined, aspectRatio: grid ? `${grid.width} / ${grid.height}` : undefined }}>
          {url && <img src={url} alt={`${label}, the finished work`} onLoad={() => setClear(true)} className={`w-full transition-opacity duration-1000 ${clear ? "opacity-100" : "opacity-0"}`} data-testid={`parcel-open-${slip.milestone}`} />}
        </div>
      )}
      <p className="text-[13px] font-semibold break-anywhere">
        {slip.name} <span className="font-normal text-ink-faint">({fileSize(slip.size)})</span>
      </p>
      {view.gone && !file ? (
        <p className="mt-1 text-[12px] text-ink-soft" data-testid={`parcel-gone-${slip.milestone}`}>
          The locked copy was deleted here some time after the payment. The copy you saved is yours to keep.
        </p>
      ) : (
        o && (
          <p className={`mt-1 text-[13px] ${broken ? "font-semibold text-brick" : "text-ink-soft"}`} aria-live="polite" data-testid={`parcel-money-${slip.milestone}`}>
            <MoneyLine o={o} review={review} symbol={symbol} />
          </p>
        )
      )}
      {o?.step === "checking" && o.of > 0 && <progress className="mt-2 h-1.5 w-full accent-cobalt" value={o.done} max={o.of} aria-label="Pieces checked" />}
      {file && loose && <p className="mt-1 text-[12px] text-ochre" data-testid={`parcel-loose-${slip.milestone}`}>The parts of this delivery do not fit together into one file, so you get all of them in a ZIP archive.</p>}
      {file && (
        <div className="mt-2">
          <Button
            variant="cobalt"
            onClick={() => {
              loose ? downloadBytes(`${slip.name}.zip`, "application/zip", file) : downloadBytes(slip.name, slip.type, file);
              setSaved(true);
            }}
            testId={`parcel-save-${slip.milestone}`}
          >
            Save my file
          </Button>
          {isTelegramMiniApp() ? (
            <>
              {/* Telegram documents downloads from an address only, not of a file a page has opened itself. */}
              <Button variant="secondary" className="ml-2" onClick={() => openInBrowser(new URLSearchParams(window.location.search).has("invoice") ? undefined : `/?invoice=${id}`)} testId={`parcel-browser-${slip.milestone}`}>
                Save it in my browser
              </Button>
              {saved && <p className="mt-1.5 text-[12px] text-ink-soft" data-testid={`parcel-saved-${slip.milestone}`}>No file on this device? Telegram did not pass it on. Your browser will.</p>}
            </>
          ) : (
            saved && <p className="mt-1.5 text-[12px] text-forest" data-testid={`parcel-saved-${slip.milestone}`}>Saved.</p>
          )}
        </div>
      )}
      <ErrorNote error={o?.error ?? null} />
      {o?.error && (
        <Button variant="secondary" className="mt-2" onClick={job} testId={`parcel-retry-${slip.milestone}`}>
          Try again
        </Button>
      )}
    </div>
  );
}

/** What the client gets to see of one delivered milestone: a look at the locked work before the approval, the file after. */
export function DeliveredWork({
  id,
  index,
  label,
  symbol,
  review,
  justPaid = false,
  arbiter = false,
  firstSample = NONE_YET,
  waiting = null,
  onMoney,
}: {
  id: number;
  index: number;
  label: string;
  /** The token this invoice was paid in. */
  symbol: string;
  review: MilestoneReview;
  /** The visitor's own approval opened it a moment ago: the page goes back up to it, since on a phone the button is far below. */
  justPaid?: boolean;
  arbiter?: boolean;
  /** The sample the visitor pointed at before the delivery was here. */
  firstSample?: number[];
  /** What stands here until the delivery has been read. */
  waiting?: ReactNode;
  /** This device has confirmed the file or proved it broken, and the ledger moved the money. */
  onMoney?: (o: Opening) => void;
}) {
  const [view, setView] = useState<ParcelView | null>(null);
  const [looked, setLooked] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [here, setHere] = useState(false);
  const opening = useOpening(id, index);
  const returned = opening?.money === "returned";
  const open = review.released || awarded(review) || returned;
  // A proof of a broken file clears the milestone on the ledger. The page goes on with what it read before.
  const [ledger, setLedger] = useState(review);
  useEffect(() => {
    if (review.file_hash) setLedger(review);
  }, [review]);
  const { file_hash: fileHash = null, key_hash: keyHash = null, pieces_root: piecesRoot = null } = ledger;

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
        const wrong = v && !v.locked ? await viewProblem(v, { file_hash: fileHash, key_hash: keyHash, pieces_root: piecesRoot }) : null;
        if (!live) return;
        setView(v);
        setProblem(wrong);
        setLooked(true);
        if (!v && !open && tries > 0) timer = setTimeout(() => void read(tries - 1), 4_000);
        // With the locked file on this device, only the key has to arrive after the approval.
        if (v && !v.locked && !wrong && !v.gone) void sealedFile(id, v.slip).then(() => live && setHere(true), () => undefined);
      } catch {
        // The card says what is on the ledger with or without the file.
        if (live && tries > 0) timer = setTimeout(() => void read(tries - 1), 4_000);
      }
    };
    if (fileHash && !(view && !view.locked)) void read(15);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // One delivery is read once; the approval changes nothing about it.
  }, [id, index, fileHash, keyHash, piecesRoot, open]);

  if (!view) {
    if (!looked) return waiting;
    if (open) return null;
    return (
      <p className="rounded-lg border border-line bg-paper p-3 text-[13px] text-ink-soft" data-testid={`parcel-none-${index}`}>
        {keyHash
          ? "The studio signed for a locked file on the ledger, but the file has not arrived here. You can approve it once it has."
          : "The studio put the fingerprint of its work on the ledger, but no file is here. Approve only if you already have the work."}
      </p>
    );
  }
  if (view.locked) {
    return (
      <p className="rounded-lg border border-line bg-paper p-3 text-[13px] text-ink-soft" data-testid={`parcel-locked-${index}`}>
        {linkSecret(id) ? `The link you opened is not the one for "${label}".` : `A file was handed in for "${label}".`} {arbiter ? "Ask one of the two sides for the link of this invoice to see it" : `Open the link that the studio sent with this delivery to ${open ? "get it" : "look at it"}`}.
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
      {open ? (
        <OpenedFile id={id} view={view} label={label} review={returned ? ledger : review} symbol={symbol} onMoney={onMoney} />
      ) : (
        <>
          {slip.samples && view.samples ? (
            <SamplePicker id={id} slip={slip} samples={slip.samples} label={label} preview={view.preview} start={view.samples} first={firstSample} onWrong={setProblem} />
          ) : (
            view.preview && <img src={view.preview} alt={`Preview of ${label}`} className="w-full max-w-[420px] rounded-lg border border-line" data-testid="parcel-preview" />
          )}
          <p className="mt-3 text-[13px] font-semibold break-anywhere">
            {slip.name} <span className="font-normal text-ink-faint">({fileSize(slip.size)})</span>
          </p>
          <p className="mt-0.5 text-[12px] text-ink-soft" data-testid={`parcel-note-${index}`}>
            {view.preview || slip.samples ? "" : "The studio added no preview; ask for one before you approve. "}
            {here ? "The whole file is on this device already, locked. " : ""}
            {keyHash
              ? "Your approval sets the money aside, and the key arrives. Your device then checks every piece: the studio is paid if all are as promised, and if one is not, the contract gives the money back."
              : "It opens on this page as soon as you approve."}
          </p>
          {slip.keyAt === "studio" && (
            <p className="mt-1.5 text-[12px] text-ink-soft" data-testid={`parcel-blind-${index}`}>
              The studio keeps the key on its own device, so nobody has opened this file before you, this server included. If the key does not come within three days of your approval, the money goes back to you.
            </p>
          )}
          {slip.v === 3 && slip.samples?.type === "application/octet-stream" && (
            <p className="mt-1.5 text-[12px] text-ink-soft" data-testid={`parcel-v3-zip-${index}`}>
              What you open here is what you get. After your approval this device puts all files back into one ZIP archive.
            </p>
          )}
          {slip.v === 3 && slip.samples?.type.startsWith("audio/") && (
            <p className="mt-1.5 text-[12px] text-ink-soft" data-testid={`parcel-v3-wav-${index}`}>
              What you play here is what you get. After your approval this device joins all clips into the whole recording.
            </p>
          )}
          {slip.v === 4 && (
            <p className="mt-1.5 text-[12px] text-ink-soft" data-testid={`parcel-v4-${index}`}>
              What you open here comes from the locked file itself: this device shows it from the bytes of that file and from nothing else.
            </p>
          )}
          {slip.v === 2 && slip.samples && view.compared === null && (
            <p className="mt-1.5 text-[12px] text-ochre" data-testid={`parcel-uncompared-${index}`}>
              The studio made these samples on its own device, and this server cannot compare them with the whole file. Ask the studio to deliver it again: newer deliveries show parts of the locked file itself.
            </p>
          )}
        </>
      )}
      {arbiter && <FileCheck slip={slip} />}
    </div>
  );
}

/** Whether `f` is the delivered file, or the one whose parts are the delivery. */
async function isDelivered(f: File, slip: ParcelSlip): Promise<boolean> {
  if ((await sha256Hex(f)) === slip.file) return true;
  if (slip.v !== 3) return false;
  const cut = (await prepareWork(f)).samples;
  return !!cut?.whole && (await sha256HexOf(assembleParts(cut, cut.parts))) === slip.file;
}

/** The arbiter gets the finished file from the studio by any way they like; this says whether it is the one it signed for. */
function FileCheck({ slip }: { slip: ParcelSlip }) {
  const [same, setSame] = useState<boolean | null>(null);
  return (
    <div className="mt-3 border-t border-line pt-3 text-[13px]" data-testid="arbiter-file-check">
      <label className="block">
        Ask the studio for the finished file, then choose it here to see whether it is the one that is locked. It stays on this device.
        <input type="file" className="mt-2 block w-full text-[12px]" onChange={(e) => { const f = e.target.files?.[0]; setSame(null); if (f) void isDelivered(f, slip).then(setSame); }} data-testid="arbiter-file" />
      </label>
      {same !== null && (
        <p className={`mt-2 font-semibold ${same ? "text-forest" : "text-brick"}`} data-testid="arbiter-file-result">
          {same ? "This is the file the studio delivered." : "This is not the file the studio delivered."}
        </p>
      )}
    </div>
  );
}
