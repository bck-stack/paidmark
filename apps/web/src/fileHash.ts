import { sha256HexOf } from "@paidmark/sdk/browser";

/** SHA-256 of a file as hex, computed on this device; the file itself is not uploaded. */
export async function sha256Hex(file: Blob): Promise<string> {
  return sha256HexOf(new Uint8Array(await file.arrayBuffer()));
}
