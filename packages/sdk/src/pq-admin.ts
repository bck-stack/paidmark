/**
 * Constants and helper utilities for `paidmark-pq-admin`, the ML-DSA-65
 * post-quantum timelocked admin account prepared for the next deployment of
 * `paidmark-escrow` and `paidmark-fx-guard`.
 *
 * Existing deployed `paidmark-escrow` and `paidmark-fx-guard` contracts have
 * no `set_admin` method; `paidmark-pq-admin` is passed as `admin` in their
 * constructors on the next deployment.
 */

export const PAIDMARK_PQ_ADMIN_CONTEXT = "paidmark/pq-admin/v1";
export const PAIDMARK_PQ_ADMIN_MIN_TIMELOCK_SECS = 48 * 3_600;
export const PAIDMARK_PQ_ADMIN_MAX_TIMELOCK_SECS = 30 * 86_400;
export const MLDSA65_PUBLIC_KEY_BYTES = 1_952;
export const MLDSA65_SIGNATURE_BYTES = 3_309;

export type PqAdminActionTag = "propose" | "cancel" | "rotate_key" | "cancel_rotate";

export interface PqAdminProposalStatus {
  readonly id: bigint;
  readonly target: string;
  readonly fnName: string;
  readonly readyAt: number;
  readonly executed: boolean;
  readonly cancelled: boolean;
}

/**
 * Returns whether a queued `paidmark-pq-admin` proposal is executable at
 * `nowSec` (Unix seconds).
 */
export function isPqProposalReady(proposal: PqAdminProposalStatus, nowSec: number): boolean {
  return !proposal.cancelled && !proposal.executed && nowSec >= proposal.readyAt;
}

/**
 * Validates that a timelock duration falls within the contract's allowed range
 * (48 hours to 30 days).
 */
export function validatePqTimelockSecs(secs: number): string | null {
  if (!Number.isInteger(secs)) return "timelock must be an integer number of seconds";
  if (secs < PAIDMARK_PQ_ADMIN_MIN_TIMELOCK_SECS) {
    return `timelock must be at least ${PAIDMARK_PQ_ADMIN_MIN_TIMELOCK_SECS} seconds (48 hours)`;
  }
  if (secs > PAIDMARK_PQ_ADMIN_MAX_TIMELOCK_SECS) {
    return `timelock must be at most ${PAIDMARK_PQ_ADMIN_MAX_TIMELOCK_SECS} seconds (30 days)`;
  }
  return null;
}
