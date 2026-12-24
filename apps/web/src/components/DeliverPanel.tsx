import { useEffect, useState } from "react";
import { PARCEL_MAX_FILE_BYTES, makeParcel, packParcel, parcelHash, type Parcel } from "@paidmark/sdk/browser";
import { api } from "../api";
import { ensureLinkSecret } from "../clientLink";
import { sha256Hex } from "../fileHash";
import { keepPacked, keepPending, packedParcel, pendingParcel, type Pending } from "../parcelStore";
import { autoPreview, cutPicture, picturePreview, type CutPicture, type Preview } from "../preview";
import { payLink } from "../receipts";
import { Button, CopyButton, ErrorNote } from "./ui";

export const fileSize = (n: number): string => (n < 1024 ? `${n} bytes` : n < 1_048_576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1_048_576).toFixed(1)} MB`);

const PICK = "inline-flex cursor-pointer items-center rounded-lg border border-line bg-white px-3 py-1.5 text-[13px] font-semibold hover:border-ink";

/**
 * The studio's side of a delivery: pick the finished file, see what the client
 * will see before paying, sign. The file is sealed on this device before it
 * leaves. A delivery whose file did not arrive can be finished here later.
 */
export function DeliverPanel({
  escrow,
  id,
  index,
  creator,
  canSign,
  ledgerHash,
  busy,
  onDeliver,
}: {
  escrow: string;
  id: number;
  index: number;
  creator: string | null;
  /** The milestone is open for a delivery and this browser holds the studio's key. */
  canSign: boolean;
  /** The hash of a delivery that is already on the ledger. */
  ledgerHash: string | null;
  busy: boolean;
  /** Puts the hash on the ledger; true when it is there. */
  onDeliver: (delivery: { fileHash: string; keyHash?: string }) => Promise<boolean>;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  /** Squares the client may open before paying; only for a picture, and only with its own blurred view. */
  const [squares, setSquares] = useState<CutPicture | null>(null);
  const [stage, setStage] = useState<"reading" | "signing" | "sending" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(() => pendingParcel(escrow, id, index));
  const mine = pending && ledgerHash === pending.hash ? pending : null;
  const tooLarge = !!file && file.size > PARCEL_MAX_FILE_BYTES;

  const run = async (work: () => Promise<void>) => {
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStage(null);
    }
  };

  const pick = (f: File) =>
    run(async () => {
      setStage("reading");
      setFile(f);
      setPreview(null);
      setSquares(null);
      const cut = await cutPicture(f);
      setSquares(cut?.squares ?? null);
      setPreview(cut?.preview ?? (await autoPreview(f)));
    });

  const seal = async (f: File, from: Pick<Pending, "keyHex" | "name" | "type" | "preview" | "ownPreview"> | null): Promise<Parcel> => {
    const p = from ? from.preview : preview;
    // The browser cuts the same picture into the same squares again.
    const cut = from ? (p && !from.ownPreview ? ((await cutPicture(f))?.squares ?? null) : null) : squares;
    return makeParcel({
      escrow,
      invoice: id,
      milestone: index,
      name: from?.name ?? f.name,
      type: from?.type ?? f.type,
      file: new Uint8Array(await f.arrayBuffer()),
      preview: p && { bytes: p.bytes, type: p.type },
      squares: cut,
      linkSecret: ensureLinkSecret(id),
      keyHex: from?.keyHex,
    });
  };

  const send = async (packed: Uint8Array, record: Pending) => {
    setStage("sending");
    await api.sendParcel(id, index, packed);
    const done = { ...record, sent: true };
    keepPending(escrow, id, index, done);
    setPending(done);
    void keepPacked(record.hash, null);
  };

  // A delivery that is on the ledger but not on the server goes out from this browser's own copy.
  const unsent = mine && !mine.sent ? mine.hash : null;
  useEffect(() => {
    if (!unsent || !mine) return;
    void packedParcel(unsent).then((packed) => packed && run(() => send(packed, mine)));
    // Once per delivery; the buttons repeat it.
  }, [unsent]);

  const deliver = () =>
    run(async () => {
      if (!file) return;
      setStage("signing");
      const parcel = await seal(file, null);
      const record: Pending = { hash: await parcelHash(parcel.slip), keyHex: parcel.keyHex, name: parcel.slip.name, type: file.type, preview, ownPreview: !squares, sent: false };
      const packed = packParcel(parcel);
      // Kept before the signature: from then on the ledger expects exactly this delivery.
      keepPending(escrow, id, index, record);
      await keepPacked(record.hash, packed);
      setPending(record);
      if (await onDeliver({ fileHash: record.hash, keyHash: parcel.slip.key })) await send(packed, record);
    });

  const resend = (f: File) =>
    run(async () => {
      if (!mine) return;
      setStage("sending");
      const parcel = await seal(f, mine);
      if ((await parcelHash(parcel.slip)) !== mine.hash) throw new Error(`this is not the file you delivered; pick "${mine.name}" as it was`);
      await send(packParcel(parcel), mine);
    });

  const onlyFingerprint = () =>
    run(async () => {
      if (!file) return;
      setStage("signing");
      await onDeliver({ fileHash: await sha256Hex(file) });
    });

  if (mine) {
    return (
      <div className="w-full rounded-lg border border-line bg-paper p-3 text-[13px]" data-testid={`parcel-${index}`}>
        {mine.sent ? (
          <>
            <p className="font-semibold">Your client can look at "{mine.name}" now</p>
            <p className="mt-0.5 text-[12px] text-ink-soft">Send this link. They can look at the locked work there. The file opens when this milestone is paid.</p>
            <p className="mono mt-1.5 break-anywhere text-[11px]" data-testid={`client-link-${index}`}>
              {payLink(id, creator)}
            </p>
            <div className="mt-2">
              <CopyButton text={payLink(id, creator)} label="Copy the link for my client" />
            </div>
          </>
        ) : (
          <>
            <p className="font-semibold">The file has not arrived yet</p>
            <p className="mt-0.5 text-[12px] text-ink-soft">Your delivery is on the ledger, but "{mine.name}" did not reach the server, and you are paid only after it did. Pick the same file once more.</p>
            <label className={`${PICK} mt-2 ${stage ? "pointer-events-none opacity-50" : ""}`}>
              {stage ? "Sending the file..." : `Pick "${mine.name}" again`}
              <input type="file" className="sr-only" disabled={stage !== null} onChange={(e) => e.target.files?.[0] && void resend(e.target.files[0])} data-testid={`resend-${index}`} />
            </label>
          </>
        )}
        <ErrorNote error={error} />
      </div>
    );
  }
  if (!canSign) return null;

  return (
    <div className={file ? "w-full rounded-lg border border-line bg-paper p-3 text-[13px]" : ""} data-testid={`deliver-panel-${index}`}>
      {!file ? (
        <label className={`${PICK} ${busy ? "pointer-events-none opacity-50" : ""}`}>
          Deliver the finished file
          <input
            type="file"
            className="sr-only"
            disabled={busy}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void pick(f);
            }}
            data-testid={`deliver-${index}`}
          />
        </label>
      ) : (
        <>
          <p className="font-semibold">
            {file.name} <span className="font-normal text-ink-faint">({fileSize(file.size)})</span>
          </p>
          {tooLarge ? (
            <p className="mt-1 text-[12px] text-brick" data-testid={`too-large-${index}`}>
              Files up to {fileSize(PARCEL_MAX_FILE_BYTES)} can be delivered here. For a larger one, deliver a small text file with its download link inside: the client reads the link after paying.
            </p>
          ) : (
            <>
              <p className="mt-1 text-[12px] text-ink-soft">{squares ? "Before paying, your client sees this blurred picture and may open five squares of it, wherever they like. You do not learn in advance which:" : preview ? "Before paying, your client sees this:" : stage === "reading" ? "Making a preview..." : "Before paying, your client sees only the name and size of this file. Add a picture of the work."}</p>
              {preview && <img src={preview.url} alt="Preview for the client" className="mt-2 max-h-[260px] max-w-full rounded-lg border border-line bg-white" data-testid={`seller-preview-${index}`} />}
              <label className={`${PICK} mt-2`}>
                {preview ? "Show another picture" : "Add a picture"}
                <input type="file" accept="image/*" className="sr-only" onChange={(e) => e.target.files?.[0] && void run(async () => {
                      setPreview(await picturePreview(e.target.files![0]!));
                      setSquares(null);
                    })} data-testid={`preview-${index}`} />
              </label>
            </>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            {!tooLarge && (
              <Button variant="cobalt" onClick={() => void deliver()} busy={stage === "signing" || stage === "sending"} disabled={busy || stage !== null} testId={`sign-delivery-${index}`}>
                {stage === "sending" ? "Sending the file..." : "Sign and deliver"}
              </Button>
            )}
            <Button variant="ghost" onClick={() => void onlyFingerprint()} disabled={busy || stage !== null} testId={`fingerprint-only-${index}`}>
              I send it another way, record its fingerprint
            </Button>
            <Button variant="ghost" onClick={() => setFile(null)} disabled={stage !== null} testId={`undo-pick-${index}`}>
              Pick another file
            </Button>
          </div>
          {!tooLarge && <p className="mt-2 text-[12px] text-ink-faint">The file is locked on this device before it leaves. Its key goes into the transaction that pays you, and the contract pays nothing without it.</p>}
        </>
      )}
      <ErrorNote error={error} />
    </div>
  );
}
