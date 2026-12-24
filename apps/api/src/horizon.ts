/** Reads from Horizon that survive a short outage, and never take an outage for an answer. */
import { errorMessage } from "@paidmark/sdk";
import { HttpError } from "./types.js";

export interface HorizonAccount {
  home_domain?: string;
  balances: { asset_type: string; asset_code?: string; asset_issuer?: string; balance: string }[];
}

const RETRY_DELAYS_MS = [300, 700, 1_500, 3_000];
const TRY_TIMEOUT_MS = 10_000;

/** GET that is repeated while the connection breaks or Horizon answers 429 or 5xx. Any other answer comes back as it is. */
export async function horizonGet(url: string, delaysMs: readonly number[] = RETRY_DELAYS_MS): Promise<Response> {
  let last = "";
  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, delaysMs[attempt - 1]));
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(TRY_TIMEOUT_MS) });
      if (res.status !== 429 && res.status < 500) return res;
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = errorMessage(e);
    }
  }
  throw new HttpError(502, `Horizon does not answer (${last}). Try again in a minute.`, "HorizonUnavailable");
}

/** A classic account; null only when Horizon says that it does not exist. */
export async function horizonAccount(horizonUrl: string, account: string, delaysMs?: readonly number[]): Promise<HorizonAccount | null> {
  const res = await horizonGet(`${horizonUrl}/accounts/${account}`, delaysMs);
  if (res.status === 404) return null;
  if (!res.ok) throw new HttpError(502, `Horizon answered HTTP ${res.status}`, "HorizonUnavailable");
  return (await res.json()) as HorizonAccount;
}
