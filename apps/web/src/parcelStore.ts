/**
 * What the studio's browser keeps about a delivery it has signed. The contract
 * pays only for exactly this delivery, so it is kept whole until the server
 * has it: if the page closes in between, it is sent from here, and without
 * this copy the same file picked again gives the same delivery. When the
 * studio keeps the key to itself, this is the only place it exists.
 */
import { base64UrlDecode, base64UrlEncode, type ParcelSlip } from "@paidmark/sdk/browser";
import { inStore } from "./browserDb";
import type { Preview } from "./preview";

export interface Pending {
  hash: string;
  keyHex: string;
  slip: ParcelSlip;
  preview: Preview | null;
  sent: boolean;
  /** The money has moved, so the key has no more use here. */
  over?: boolean;
}

const PREFIX = "paidmark.parcel2.";
const key = (escrow: string, id: number | string, idx: number) => `${PREFIX}${escrow}.${id}.${idx}`;

export function keepPending(escrow: string, id: number | string, idx: number, p: Pending): void {
  localStorage.setItem(key(escrow, id, idx), JSON.stringify({ ...p, preview: p.preview && { type: p.preview.type, url: p.preview.url, bytes: base64UrlEncode(p.preview.bytes) } }));
}

function parse(text: string | null): Pending | null {
  try {
    const v = JSON.parse(text ?? "null") as (Omit<Pending, "preview"> & { preview: { type: string; url: string; bytes: string } | null }) | null;
    return v && { ...v, preview: v.preview && { ...v.preview, bytes: base64UrlDecode(v.preview.bytes) } };
  } catch {
    return null;
  }
}

export const pendingParcel = (escrow: string, id: number | string, idx: number): Pending | null => parse(localStorage.getItem(key(escrow, id, idx)));

/** Deliveries whose key only this browser has, as long as somebody may still ask for it. */
export function keptKeys(): Pending[] {
  try {
    return Object.keys(localStorage)
      .filter((k) => k.startsWith(PREFIX))
      .map((k) => parse(localStorage.getItem(k)))
      .filter((p): p is Pending => !!p && p.sent && !p.over && p.slip.keyAt === "studio");
  } catch {
    return [];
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
