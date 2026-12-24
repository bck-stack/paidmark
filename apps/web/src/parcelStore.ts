/**
 * What the studio's browser keeps about a delivery it has signed: if the page
 * closes before the file has reached the server, the same file picked again
 * gives the same delivery.
 */
import { base64UrlDecode, base64UrlEncode } from "@paidmark/sdk/browser";
import type { Preview } from "./preview";

export interface Pending {
  hash: string;
  keyHex: string;
  name: string;
  type: string;
  preview: Preview | null;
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
