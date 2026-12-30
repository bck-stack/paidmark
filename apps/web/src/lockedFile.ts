/** Sealed files this page holds. They are of no use without the key, which comes with the payment. */
import { brokenPiece, leavesProblem, openParcel, sealedBytes, sha256HexOf, uncover, type BadPiece, type ParcelSlip } from "@paidmark/sdk/browser";
import { api } from "./api";
import { linkSecret } from "./clientLink";

const KEEP = 4;

export interface Sealed {
  bytes: Uint8Array;
  /** Two hashes of every piece, which lead to the root on the ledger. */
  leaves: Uint8Array;
}

const OTHER = "the server sent something else than the studio delivered";

/** Runs `load` once for each delivery and forgets a failed try. */
function once<T>(load: (id: number, slip: ParcelSlip) => Promise<T>): (id: number, slip: ParcelSlip) => Promise<T> {
  const held = new Map<string, Promise<T>>();
  return (id, slip) => {
    let p = held.get(slip.pieces);
    if (!p) {
      p = load(id, slip);
      held.set(slip.pieces, p);
      if (held.size > KEEP) held.delete(held.keys().next().value!);
      p.catch(() => held.delete(slip.pieces));
    }
    return p;
  };
}

/** The list of pieces, which has to lead to the root on the ledger. */
export const piecesOf = once(async (id, slip) => {
  const leaves = await api.parcelPart(id, slip.milestone, "leaves");
  if (leavesProblem(slip, leaves)) throw new Error(OTHER);
  return leaves;
});

/** The sealed file, compared piece by piece with what the ledger names. */
export const sealedFile = once(async (id, slip): Promise<Sealed> => {
  const [stored, leaves] = await Promise.all([api.parcelPart(id, slip.milestone, "sealed"), piecesOf(id, slip)]);
  // A longer one lies under a second lock, whose key only this client's link has.
  const bytes = stored.length === sealedBytes(slip) ? stored : await uncover(stored, linkSecret(id) ?? "");
  if (!bytes) throw new Error(OTHER);
  if ((await brokenPiece(slip, leaves, bytes)) !== null) throw new Error(OTHER);
  return { bytes, leaves };
});

/**
 * Opens the file on this device and checks every piece of it. `bad` is one
 * that is not what the studio promised, in the form the contract takes as proof.
 */
export async function openFile(id: number, slip: ParcelSlip, keyHex: string, progress?: (done: number, of: number) => void): Promise<{ file: Uint8Array; loose: boolean; bad: null } | { file: null; bad: BadPiece }> {
  const { bytes, leaves } = await sealedFile(id, slip);
  const o = await openParcel(slip, leaves, bytes, keyHex, progress);
  if (o.bad) return { file: null, bad: o.bad };
  // The pieces decide about the money. Parts that make the file themselves need no second look at the whole.
  if (slip.v === 2 && (await sha256HexOf(o.file)) !== slip.file) throw new Error("every piece is as promised, but the slip names another file");
  return { file: o.file, loose: o.loose, bad: null };
}
