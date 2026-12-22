/**
 * CAP-71 guardian recovery codes.
 *
 * When the API deploys a passkey account with the API sponsor as its
 * recovery guardian, anyone could otherwise ask the API to rotate that
 * account's passkey. The deploy response therefore carries a recovery code,
 * `HMAC-SHA256(sponsor seed, domain || account)`, and `POST
 * /api/passkey/rotate` only signs as guardian when the caller presents it.
 * The code is stateless (it survives API restarts), unique per account and
 * never logged. It is not returned when the account already existed, since
 * credential ids and public keys are public on-chain.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const DOMAIN = "waybill-guardian-recovery-v1";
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
