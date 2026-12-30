/**
 * CAP-71 guardian recovery codes.
 *
 * When the API deploys a passkey account with its own guardian key as the
 * recovery guardian, anyone could otherwise ask the API to rotate that
 * account's passkey. The deploy response therefore carries a recovery code,
 * `HMAC-SHA256(guardian seed, domain || account)`, and `POST
 * /api/passkey/recover` only signs as guardian when the caller presents it.
 * The code is stateless (it survives API restarts), unique per account and
 * never logged. It is not returned when the account already existed, since
 * credential ids and public keys are public on-chain.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const DOMAIN = "paidmark-guardian-recovery-v1";
/** 128-bit code, 32 hex characters. */
export const RECOVERY_CODE_HEX_LEN = 32;

export function recoveryCodeFor(guardianSeed: Uint8Array, accountId: string): string {
  return createHmac("sha256", guardianSeed).update(`${DOMAIN}|${accountId}`).digest("hex").slice(0, RECOVERY_CODE_HEX_LEN);
}

/** Constant-time check of a presented recovery code. */
export function verifyRecoveryCode(guardianSeed: Uint8Array, accountId: string, presented: string): boolean {
  const expected = Buffer.from(recoveryCodeFor(guardianSeed, accountId), "utf8");
  const got = Buffer.from(presented.trim().toLowerCase(), "utf8");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/**
 * Per-invoice cancel codes.
 *
 * `cancel_invoice` is creator-authorized on-chain, and the creator of every
 * invoice made through this API is the API's relayer channel account. Without
 * a second factor anyone could ask the API to cancel any open invoice it
 * created. `POST /api/invoices/create` therefore returns a cancel code,
 * `HMAC-SHA256(channel seed, "paidmark-invoice-cancel-v1|" || invoice id)`
 * (first 32 hex characters), and `POST /api/invoices/:id/cancel` (and
 * `/refund` with `execute: true`) only relays `cancel_invoice` when the
 * caller presents it. Stateless, unique per invoice, never logged and never
 * part of `GET /api/invoices` or `GET /api/invoices/:id`.
 */
const CANCEL_DOMAIN = "paidmark-invoice-cancel-v1";
/** 128-bit code, 32 hex characters. */
export const CANCEL_CODE_HEX_LEN = 32;

export function deriveCancelCode(channelSeed: Uint8Array, invoiceId: number | string): string {
  return createHmac("sha256", channelSeed).update(`${CANCEL_DOMAIN}|${String(invoiceId)}`).digest("hex").slice(0, CANCEL_CODE_HEX_LEN);
}

/** Constant-time check of a presented cancel code. Missing or malformed codes fail. */
export function verifyCancelCode(channelSeed: Uint8Array, invoiceId: number | string, presented: string | null | undefined): boolean {
  if (typeof presented !== "string") return false;
  const expected = Buffer.from(deriveCancelCode(channelSeed, invoiceId), "utf8");
  const got = Buffer.from(presented.trim().toLowerCase(), "utf8");
  return got.length === expected.length && timingSafeEqual(got, expected);
}
