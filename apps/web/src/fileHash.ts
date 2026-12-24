import { bytesToHex } from "@paidmark/sdk/browser";

/** SHA-256 of a file as hex, computed on this device; the file itself is not uploaded. */
export async function sha256Hex(file: Blob): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer())));
}
