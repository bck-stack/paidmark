/**
 * What the studio's browser keeps about a delivery it has signed. The contract
 * pays only with the key of exactly this delivery, so it is kept whole until
 * the server has it: if the page closes in between, it is sent from here, and
 * without this copy the same file picked again gives the same delivery.
 */
import { base64UrlDecode, base64UrlEncode } from "@paidmark/sdk/browser";
import { inStore } from "./browserDb";
import type { Preview } from "./preview";

export interface Pending {
  hash: string;
  keyHex: string;
  name: string;
  type: string;
  preview: Preview | null;
  /** The studio chose another picture as the preview, so the file was not cut into squares. */
  ownPreview?: boolean;
  sent: boolean;
}

const key = (escrow: string, id: number | string, idx: number) => `paidmark.parcel.${escrow}.${id}.${idx}`;

export function keepPending(escrow: string, id: number | string, idx: number, p: Pending): void {
  localStorage.setItem(key(escrow, id, idx), JSON.stringify({ ...p, preview: p.preview && { type: p.preview.type, url: p.preview.url, bytes: base64UrlEncode(p.preview.bytes) } }));
}

export function pendingParcel(escrow: string, id: number | string, idx: number): Pending | null {
  try {
    const v = JSON.parse(localStorage.getItem(key(escrow, id, idx)) ?? "null") as (Omit<Pending, "preview"> & { preview: { type: string; url: string; bytes: string } | null }) | null;
    return v && { ...v, preview: v.preview && { ...v.preview, bytes: base64UrlDecode(v.preview.bytes) } };
  } catch {
    return null;
  }
}

/** Keeps the packed delivery, or drops it with null. A browser that refuses still has the file to pick again. */
export async function keepPacked(hash: string, packed: Uint8Array | null): Promise<void> {
  try {
    // Too large for localStorage.
    await inStore("parcels", "readwrite", (s): IDBRequest<IDBValidKey | undefined> => (packed ? s.put(packed, hash) : s.delete(hash)) as IDBRequest<IDBValidKey | undefined>);
  } catch {
    // Private windows may refuse.
  }
}

export async function packedParcel(hash: string): Promise<Uint8Array | null> {
  try {
    return (await inStore<Uint8Array | undefined>("parcels", "readonly", (s) => s.get(hash))) ?? null;
  } catch {
    return null;
  }
}
