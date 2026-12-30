import { useEffect, useState } from "react";
import { PARCEL_MAX_FILE_BYTES, coverParcel, freeSamples, makeParcel, packParcel, parcelHash, type Parcel } from "@paidmark/sdk/browser";
import { api, type DeliveryHashes } from "../api";
import { ensureLinkSecret } from "../clientLink";
import { sha256Hex } from "../fileHash";
import { keepPacked, keepPending, packedParcel, pendingParcel, type Pending } from "../parcelStore";
import { picturePreview, prepareWork, type Preview, type Samples } from "../preview";
import { payLink } from "../receipts";
import { sampleName } from "./SamplePicker";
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
  /** Puts the hashes on the ledger; true when they are there. */
  onDeliver: (delivery: DeliveryHashes) => Promise<boolean>;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  /** Parts of the work, of which the client may open a few before paying. */
  const [samples, setSamples] = useState<Samples | null>(null);
  /** The key stays in this browser instead of on the server. */
  const [keepKey, setKeepKey] = useState(false);
  const [stage, setStage] = useState<"reading" | "signing" | "sending" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(() => pendingParcel(escrow, id, index));
  const mine = pending && ledgerHash === pending.hash ? pending : null;
  const tooLarge = !!file && file.size > PARCEL_MAX_FILE_BYTES;
  /** Samples beside the file are compared with it by the server, which needs the key for that. */
  const serverCompares = !!samples && !samples.whole && !samples.pieces;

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
      setSamples(null);
      if (f.size > PARCEL_MAX_FILE_BYTES) return;
      const work = await prepareWork(f);
      setSamples(work.samples);
      setPreview(work.preview);
    });

  const pngName = (name: string) => (/\.png$/i.test(name) ? name : `${name.replace(/\.[^.]+$/, "")}.png`);

  const seal = async (f: File, from: Pending | null): Promise<Parcel & { keyHex: string }> => {
    const p = from ? from.preview : preview;
    // The browser cuts the same file into the same parts again.
    const cut = from ? (from.slip.samples ? (await prepareWork(f)).samples : null) : samples;
    const isPngSquares = !!cut?.grid && !!cut.whole;
    return makeParcel({
      escrow,
      invoice: id,
      milestone: index,
      name: from?.slip.name ?? (isPngSquares ? pngName(f.name) : f.name),
      type: from?.slip.type ?? (isPngSquares ? "image/png" : f.type),
      file: new Uint8Array(await f.arrayBuffer()),
      preview: p && { bytes: p.bytes, type: p.type },
      samples: cut,
      linkSecret: ensureLinkSecret(id),
      keyAt: from?.slip.keyAt ?? (keepKey && !serverCompares ? "studio" : "server"),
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
    if (!unsent || !mine || stage) return;
    void packedParcel(unsent).then((packed) => packed && run(() => send(packed, mine)));
    // Once per delivery; the buttons repeat it.
  }, [unsent]);

  const deliver = () =>
    run(async () => {
      if (!file) return;
      setStage("signing");
      const parcel = await seal(file, null);
      const record: Pending = { hash: await parcelHash(parcel.slip), keyHex: parcel.keyHex, slip: parcel.slip, preview, sent: false };
      const packed = packParcel(await coverParcel(parcel, ensureLinkSecret(id)));
      // Kept before the signature: from then on the ledger expects exactly this delivery.
      keepPending(escrow, id, index, record);
      await keepPacked(record.hash, packed);
      setPending(record);
      if (await onDeliver({ fileHash: record.hash, keyHash: parcel.slip.key, piecesRoot: parcel.slip.pieces })) await send(packed, record);
    });

  const resend = (f: File) =>
    run(async () => {
      if (!mine) return;
      setStage("sending");
      const parcel = await seal(f, mine);
      if ((await parcelHash(parcel.slip)) !== mine.hash) throw new Error(`this is not the file you delivered; pick "${mine.slip.name}" as it was`);
      await send(packParcel(await coverParcel(parcel, ensureLinkSecret(id))), mine);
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
            <p className="font-semibold">Your client can look at "{mine.slip.name}" now</p>
            <p className="mt-0.5 text-[12px] text-ink-soft">Send this link. They can look at the locked work there. The file opens when they approve it.</p>
            {mine.slip.keyAt === "studio" && (
              <p className="mt-1 text-[12px] text-ochre" data-testid={`key-here-${index}`}>
                {mine.over ? "The key of this file was in this browser. It has done its work." : "Only this browser has the key. Keep a page of this site open: it answers when your client opens a sample, and gives the key once the contract has set the money aside. If no key comes within three days of the approval, the money goes back to the client."}
              </p>
            )}
            <p className="mono mt-1.5 break-anywhere text-[11px]" data-testid={`client-link-${index}`}>
              {payLink(id, creator)}
            </p>
            <div className="mt-2">
              <CopyButton text={payLink(id, creator)} label="Copy the link for my client" />
            </div>
          </>
        ) : (
          <>
            <p className="font-semibold">{stage ? "The file is on its way" : "The file has not arrived yet"}</p>
            <p className="mt-0.5 text-[12px] text-ink-soft">
              {stage
                ? "Keep this page open for a moment."
                : `Your delivery is on the ledger, but "${mine.slip.name}" did not reach the server, and you are paid only after it did. Pick the same file once more.`}
            </p>
            <label className={`${PICK} mt-2 ${stage ? "pointer-events-none opacity-50" : ""}`}>
              {stage ? "Sending the file..." : `Pick "${mine.slip.name}" again`}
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
              <p className="mt-1 text-[12px] text-ink-soft">
                {samples?.grid && serverCompares
                  ? "Before paying, your client sees this blurred picture and may open five squares of it, wherever they like. After paying they get your file itself. The server compares the squares with it when it arrives."
                  : samples?.grid
                  ? "Before paying, your client sees this blurred picture and may open five squares of it, wherever they like. After paying, their device puts all squares together into one lossless PNG."
                  : samples?.whole && samples.type === "application/octet-stream"
                    ? `Before paying, your client may open ${freeSamples(samples)} of these ${samples.labels.length} files, whichever they like. After paying, their device puts all of them back into one ZIP archive.`
                    : samples?.whole && samples.type.startsWith("audio/")
                      ? `Before paying, your client may play ${freeSamples(samples)} of these ${samples.labels.length} clips, whichever they like. After paying, their device joins all clips into your file again, byte for byte.`
                      : samples?.pieces
                        ? `Before paying, your client may open ${freeSamples(samples)} of these ${samples.labels.length} parts, whichever they like. Each one is shown from the bytes of your file itself, and after paying they get the file as it is.`
                      : samples
                        ? `Before paying, your client may open ${freeSamples(samples)} of these ${samples.labels.length} parts, whichever they like. You do not learn in advance which:`
                        : preview
                          ? "Before paying, your client sees this:"
                          : stage === "reading"
                            ? "Making a preview..."
                            : "Before paying, your client sees only the name and size of this file. Add a picture of the work."}
              </p>
              {preview && <img src={preview.url} alt="Preview for the client" className="mt-2 max-h-[260px] max-w-full rounded-lg border border-line bg-white" data-testid={`seller-preview-${index}`} />}
              {samples && !samples.grid && (
                <ul className="mt-2 flex max-h-[120px] flex-wrap gap-1 overflow-y-auto text-[11px] text-ink-soft" data-testid={`seller-samples-${index}`}>
                  {samples.labels.map((_, n) => (
                    <li key={n} className="max-w-full rounded border border-line bg-white px-1.5 py-0.5 break-anywhere">
                      {sampleName(samples, n)}
                    </li>
                  ))}
                </ul>
              )}
              <label className={`${PICK} mt-2`}>
                {preview ? "Show another picture" : "Add a picture"}
                <input type="file" accept="image/*" className="sr-only" onChange={(e) => e.target.files?.[0] && void run(async () => {
                      setPreview(await picturePreview(e.target.files![0]!));
                      // Squares belong on their own blurred picture.
                      if (samples?.grid) setSamples(null);
                    })} data-testid={`preview-${index}`} />
              </label>
              {!serverCompares && (
                <p className="mt-3 text-[12px] text-ink-soft" data-testid={`second-lock-${index}`}>
                  The file leaves this browser under two locks. Only your client's link opens the second one, so this server cannot look inside.
                </p>
              )}
              <label className={`mt-3 flex items-start gap-2 text-[12px] ${serverCompares ? "hidden" : ""}`}>
                <input type="checkbox" className="mt-0.5 accent-cobalt" checked={keepKey} onChange={(e) => setKeepKey(e.target.checked)} data-testid={`keep-key-${index}`} />
                <span>
                  <strong>Keep the key in this browser only.</strong> Then this server does not even have the key, and a page of this site has to stay open here until your client has approved.
                </span>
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
          {!tooLarge && <p className="mt-2 text-[12px] text-ink-faint">The file is locked on this device before it leaves. Once your client has approved, the money is set aside and the key goes on the ledger. Their device checks every piece, and the contract pays you.</p>}
        </>
      )}
      <ErrorNote error={error} />
    </div>
  );
}
