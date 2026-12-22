/** CAP-84 invoice deposit addresses via `@stellar/stellar-sdk`. */
import { StrKey, encodeMuxedContractAddress, extractBaseAddress } from "@stellar/stellar-sdk";

/**
 * The unique `W...` deposit address of an invoice. The second argument to
 * `encodeMuxedContractAddress` must be a decimal string.
 */
export function deriveInvoiceAddress(escrowContractId: string, invoiceId: string | number | bigint): string {
  const id = String(invoiceId);
  if (!/^\d+$/.test(id)) throw new Error("invoice id must be a non-negative integer");
  return encodeMuxedContractAddress(escrowContractId, id);
}

/** Parses a `W...` address into `{ contractId, invoiceId }`. */
export function parseInvoiceAddress(wAddress: string): { contractId: string; invoiceId: string } {
  if (!StrKey.isValidMuxedContract(wAddress)) {
    throw new Error("not a CAP-84 muxed contract address (W...)");
  }
  const raw = StrKey.decodeMuxedContract(wAddress);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  return {
    contractId: extractBaseAddress(wAddress),
    invoiceId: view.getBigUint64(32, false).toString(),
  };
}

/** True when `wAddress` is the deposit address of `invoiceId` on `escrowContractId`. */
export function verifyInvoiceAddress(wAddress: string, escrowContractId: string, invoiceId: string | number | bigint): boolean {
  try {
    const parsed = parseInvoiceAddress(wAddress);
    return parsed.contractId === escrowContractId && parsed.invoiceId === String(invoiceId);
  } catch {
    return false;
  }
}
