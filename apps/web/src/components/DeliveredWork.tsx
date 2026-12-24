import { useEffect, useState } from "react";
import { base64UrlDecode, hexToBytes, openSealed, parcelHash, sha256HexOf, slipProblem, type ParcelSlip } from "@paidmark/sdk/browser";
import { api, type ParcelView } from "../api";
import { linkSecret } from "../clientLink";
import { sha256Hex } from "../fileHash";
import { downloadBytes } from "../receipts";
import { fileSize } from "./DeliverPanel";
import { Button, ErrorNote } from "./ui";

const fromBase64 = (s: string) => base64UrlDecode(s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));

/** Compares what the server showed with the hash the studio put on the ledger. */
export async function viewProblem(view: ParcelView & { locked: false }, ledgerHash: string | null): Promise<string | null> {
  const wrong = slipProblem(view.slip);
  if (wrong) return wrong;
  if ((await parcelHash(view.slip)) !== ledgerHash) return "this is not the delivery whose hash is on the ledger";
  const shown = view.preview ? await sha256HexOf(fromBase64(view.preview.slice(view.preview.indexOf(",") + 1))) : null;
  return shown === view.slip.preview ? null : "the preview is not the one the studio signed";
}

/** Fetches the paid file, opens it here and checks it before it is saved. */
export async function fetchPaidFile(id: number, slip: ParcelSlip): Promise<Uint8Array> {
  const { sealed, keyHex } = await api.openParcel(id, slip.milestone);
  if ((await sha256HexOf(sealed)) !== slip.sealed || (await sha256HexOf(hexToBytes(keyHex))) !== slip.key) throw new Error("the server sent something else than the studio delivered");
  const file = await openSealed(sealed, keyHex);
  if ((await sha256HexOf(file)) !== slip.file) throw new Error("the file is not the one the studio signed for");
  return file;
}

/** What the client gets to see of one delivered milestone: the marked preview before paying, the file after. */
export function DeliveredWork({ id, index, label, ledgerHash, released, arbiter = false }: { id: number; index: number; label: string; ledgerHash: string | null; released: boolean; arbiter?: boolean }) {
  const [view, setView] = useState<ParcelView | null>(null);
  const [looked, setLooked] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The hash is on the ledger a moment before the file is here.
    const read = async (tries: number) => {
      try {
        const v = (await api.parcels(id)).parcels.find((p) => p.milestone === index) ?? null;
        const wrong = v && !v.locked ? await viewProblem(v, ledgerHash) : null;
        if (!live) return;
        setView(v);
        setProblem(wrong);
        setLooked(true);
        if (!v && !released && tries > 0) timer = setTimeout(() => void read(tries - 1), 4_000);
      } catch {
        // The card says what is on the ledger with or without the file.
      }
    };
    if (ledgerHash) void read(15);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [id, index, ledgerHash, released]);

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
        {linkSecret(id) ? `The link you opened is not the one for "${label}".` : `A file was handed in for "${label}".`} {arbiter ? "Ask one of the two sides for the link of this invoice to see its preview" : `Open the link that the studio sent with this delivery to ${released ? "get it" : "see its preview"}`}.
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
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      downloadBytes(slip.name, slip.type, await fetchPaidFile(id, slip));
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="rounded-lg border border-line bg-white p-3" data-testid={`parcel-view-${index}`}>
      {view.preview && !released && <img src={view.preview} alt={`Preview of ${label}`} className="mb-2 w-full max-w-[420px] rounded-lg border border-line" data-testid="parcel-preview" />}
      <p className="text-[13px] font-semibold break-anywhere">
        {slip.name} <span className="font-normal text-ink-faint">({fileSize(slip.size)})</span>
      </p>
      {released ? (
        <div className="mt-2 space-y-1.5">
          <Button variant="cobalt" onClick={() => void save()} busy={busy} testId={`parcel-save-${index}`}>
            Save my file
          </Button>
          {saved && <p className="text-[12px] text-forest" data-testid={`parcel-saved-${index}`}>Saved. It is the same file the studio put its signature on before you paid.</p>}
        </div>
      ) : (
        <p className="mt-0.5 text-[12px] text-ink-soft">
          {view.preview ? "" : "The studio added no preview; ask for one before you approve. "}The finished file is here already, locked. It opens on this page as soon as you approve, and it must be exactly the file the studio signed for.
        </p>
      )}
      {arbiter && <FileCheck fileHash={slip.file} />}
      <ErrorNote error={error} />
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
