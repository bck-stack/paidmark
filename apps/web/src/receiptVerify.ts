import { bytesToHex, canonicalJson, canonicalReceipt, encodeMuxedContractLocal, utf8 } from "@paidmark/sdk/browser";
import type { InvoiceDetail, ReceiptInfo } from "./api";

export interface ReceiptVerdict {
  ok: boolean;
  /** SHA-256 of the receipt rebuilt in this browser. */
  local: string;
  steps: { label: string; ok: boolean }[];
}

/** SHA-256 in this browser, straight through Web Crypto. */
export async function sha256HexOf(text: string): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(text) as BufferSource)));
}

/**
 * Checks a served receipt against fresh on-chain reads without trusting the
 * server: the canonical receipt is rebuilt from `get_invoice` and
 * `get_receipts`, the W... address is re-derived locally, and both the
 * served bytes and the rebuilt receipt are hashed with `crypto.subtle`.
 */
export async function verifyReceiptIntegrity(input: {
  info: Pick<ReceiptInfo, "receipt" | "canonicalJson" | "sha256">;
  detail: Pick<InvoiceDetail, "invoice" | "receipts">;
  invoiceId: number;
  /** Escrow id from deployments/testnet.json; skipped when unknown. */
  expectedEscrow?: string | null;
}): Promise<ReceiptVerdict> {
  const { info, detail, invoiceId, expectedEscrow } = input;
  const escrow = info.receipt.escrowContractId;
  const localJson = canonicalJson(canonicalReceipt(detail.invoice, detail.receipts, escrow));
  const local = await sha256HexOf(localJson);
  const served = await sha256HexOf(info.canonicalJson);
  const steps = [
    { label: "Escrow contract matches deployments/testnet.json", ok: !expectedEscrow || expectedEscrow === escrow },
    { label: "W... address re-derived in this browser (CRC16-XModem StrKey)", ok: encodeMuxedContractLocal(escrow, invoiceId) === info.receipt.muxedAddress },
    { label: "Canonical JSON rebuilt from fresh on-chain reads equals the served bytes", ok: localJson === info.canonicalJson },
    { label: "crypto.subtle SHA-256 of the served bytes equals the published fingerprint", ok: served === info.sha256 },
    { label: "crypto.subtle SHA-256 of the rebuilt receipt equals the published fingerprint", ok: local === info.sha256 },
  ];
  return { ok: steps.every((s) => s.ok), local, steps };
}
