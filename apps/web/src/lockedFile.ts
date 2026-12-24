/** Sealed files this page holds. They are of no use without the key, which comes with the payment. */
import { bytesToHex, hexToBytes, openSealed, sha256HexOf, type ParcelSlip } from "@paidmark/sdk/browser";
import { api } from "./api";

const KEEP = 4;
const held = new Map<string, Promise<Uint8Array>>();

/** The sealed file, fetched once and compared with the slip. */
export function sealedFile(id: number, slip: ParcelSlip): Promise<Uint8Array> {
  let p = held.get(slip.sealed);
  if (!p) {
    p = api.sealedParcel(id, slip.milestone).then(async (sealed) => {
      if ((await sha256HexOf(sealed)) !== slip.sealed) throw new Error("the server sent something else than the studio delivered");
      return sealed;
    });
    held.set(slip.sealed, p);
    if (held.size > KEEP) held.delete(held.keys().next().value!);
    p.catch(() => held.delete(slip.sealed));
  }
  return p;
}

/**
 * Opens the file on this device. The key is on the ledger when the milestone
 * was approved or claimed; after a split the server hands it out.
 */
export async function openFile(id: number, slip: ParcelSlip, fileKey: string | null): Promise<Uint8Array> {
  const [sealed, keyHex] = await Promise.all([sealedFile(id, slip), fileKey ?? api.parcelKey(id, slip.milestone)]);
  if ((await sha256HexOf(hexToBytes(keyHex))) !== slip.key) throw new Error("this is not the key the studio promised");
  const file = await openSealed(sealed, keyHex);
  if (bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(file)))) !== slip.file) throw new Error("the file is not the one the studio signed for");
  return file;
}
