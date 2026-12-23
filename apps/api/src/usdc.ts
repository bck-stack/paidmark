/**
 * Live Testnet USDC funding for the demo payer.
 *
 * Passkey smart accounts are `C...` contracts, so they hold Circle Testnet
 * USDC through the USDC SAC without a trustline. The sponsor (a classic
 * `G...` account) opens a USDC trustline, buys what it is missing on the
 * Testnet SDEX with `pathPaymentStrictReceive` (XLM to USDC, bounded
 * `sendMax`) and then sends the payer exactly the USDC it lacks with a SAC
 * transfer. Every amount here is in 7-decimal stroops.
 */
import { HttpError } from "./types.js";

const E7 = 10_000_000n;
/** Most USDC one demo funding may buy (25 Testnet USDC). */
export const DEMO_USDC_CAP_STROOPS = 25n * E7;
/** Bought on top of the shortfall, so most fundings are one transfer without a purchase before it. */
export const USDC_PURCHASE_BUFFER_STROOPS = 10n * E7;
/** `sendMax` = SDEX path quote plus this margin. */
export const SDEX_SEND_MAX_BUFFER_BPS = 500n;
/** Hard ceiling on XLM spent per SDEX purchase (1,000 Testnet XLM). */
export const SDEX_SEND_MAX_CAP_STROOPS = 1_000n * E7;

/** `"12.5"` (Horizon amount, at most 7 decimals) to stroops. */
export function amountToStroops(amount: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(amount.trim());
  if (!m) throw new Error(`invalid amount: ${amount}`);
  return BigInt(m[1]!) * E7 + BigInt((m[2] ?? "").padEnd(7, "0"));
}

/** Stroops to a Horizon amount string with exactly 7 decimals and no grouping. */
export function stroopsToAmount(v: bigint): string {
  if (v < 0n) throw new Error("amount must not be negative");
  return `${v / E7}.${(v % E7).toString().padStart(7, "0")}`;
}

/**
 * How much USDC the sponsor must buy so it can send the payer `needStroops`.
 * 0 when it already holds enough. Throws 409 when one funding would need
 * more than the 25 USDC demo cap.
 */
export function planUsdcPurchase(needStroops: bigint, sponsorHeldStroops: bigint, cap: bigint = DEMO_USDC_CAP_STROOPS): bigint {
  if (needStroops <= 0n) return 0n;
  if (needStroops > cap) {
    throw new HttpError(
      409,
      `the payer needs ${stroopsToAmount(needStroops)} USDC, above the ${stroopsToAmount(cap)} USDC live demo funding cap; use a smaller invoice or fund the passkey account with Testnet USDC first`,
      "UsdcDemoCapExceeded",
    );
  }
  const shortfall = needStroops - (sponsorHeldStroops > 0n ? sponsorHeldStroops : 0n);
  if (shortfall <= 0n) return 0n;
  const withBuffer = shortfall + USDC_PURCHASE_BUFFER_STROOPS;
  return withBuffer > cap ? cap : withBuffer;
}

/**
 * Bounded `sendMax` for a strict-receive purchase: the cheapest Horizon path
 * quote plus a 5% margin, refused (409) above the 1,000 XLM ceiling.
 */
export function boundedSendMax(sourceAmount: string, bufferBps: bigint = SDEX_SEND_MAX_BUFFER_BPS, cap: bigint = SDEX_SEND_MAX_CAP_STROOPS): string {
  const quoted = amountToStroops(sourceAmount);
  if (quoted <= 0n) throw new HttpError(502, "SDEX returned an empty path quote", "SdexNoPath");
  const max = (quoted * (10_000n + bufferBps) + 9_999n) / 10_000n;
  if (max > cap) {
    throw new HttpError(
      409,
      `buying USDC on the Testnet SDEX would cost up to ${stroopsToAmount(max)} XLM, above the ${stroopsToAmount(cap)} XLM ceiling`,
      "SdexPriceTooHigh",
    );
  }
  return stroopsToAmount(max);
}

/** One `/paths/strict-receive` record from Horizon. */
export interface StrictReceivePath {
  source_amount: string;
  source_asset_type: string;
  path: { asset_type: string; asset_code?: string; asset_issuer?: string }[];
}

/** Cheapest XLM-sourced path, or null when Horizon found none. */
export function cheapestXlmPath(records: StrictReceivePath[]): StrictReceivePath | null {
  let best: StrictReceivePath | null = null;
  for (const r of records) {
    if (r.source_asset_type !== "native") continue;
    if (!best || amountToStroops(r.source_amount) < amountToStroops(best.source_amount)) best = r;
  }
  return best;
}
