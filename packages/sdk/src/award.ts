/**
 * For a studio that keeps the key of a delivery on its own device: whether the
 * contract has set the money aside for it. The device asks a public Stellar
 * RPC server, so nobody else can talk it into giving the key away.
 */
import { scv } from "./stellar.js";
import type { PaidmarkStellar } from "./stellar.js";

interface Review {
  released: boolean;
  file_hash: string | null;
  awarded_at: string | number | bigint;
}

/** `over`: paid already, or the milestone no longer holds this delivery. */
export type AwardState = "locked" | "awarded" | "over";

export async function awardState(chain: Pick<PaidmarkStellar, "read">, escrow: string, invoice: number, milestone: number, slipHash: string): Promise<AwardState> {
  const review = (await chain.read<Review[]>(escrow, "get_milestone_review", [scv.u64(invoice)])).value[milestone];
  if (!review || review.released || review.file_hash !== slipHash) return "over";
  return String(review.awarded_at) === "0" ? "locked" : "awarded";
}
