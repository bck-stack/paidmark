/**
 * SEP-0007 `web+stellar:pay` URIs, so a payer can settle an invoice from any
 * external wallet that understands the scheme. Browser safe (no Node or
 * Stellar SDK imports).
 *
 * The `memo` and `memo_type` parameters are never emitted: a CAP-84 `W...`
 * destination already carries the invoice id, so a memo is not needed and a
 * wrong memo cannot misroute the payment.
 */
import { isAccountIdLocal, isContractIdLocal, isMuxedAccountLocal, isMuxedContractAddress } from "./muxed-core.js";
import { plainE7 } from "./bookkeeping.js";

export const SEP7_PAY_PREFIX = "web+stellar:pay";
/** SEP-0007 limits `msg` to 300 characters. */
export const SEP7_MAX_MSG_LENGTH = 300;
/** Issuer of Circle's Testnet USDC; its SAC is `TESTNET.usdcSac`. */
export const TESTNET_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
/** Issuer of Circle's Testnet EURC; its SAC is `TESTNET.eurcSac`. */
export const TESTNET_EURC_ISSUER = "GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO";
/** Issuer of a settlement asset, or undefined for native XLM. */
export const testnetIssuerOf = (symbol: string): string | undefined => ({ USDC: TESTNET_USDC_ISSUER, EURC: TESTNET_EURC_ISSUER })[symbol];

export interface Sep0007PayParams {
  /** `W...` invoice address (or any valid `G...`, `M...` or `C...` address). */
  destination: string;
  /** Decimal amount with at most 7 fraction digits, for example `"240.3854309"`. */
  amount: string;
  /** Omit (or `"XLM"` without an issuer) for native XLM. */
  assetCode?: string;
  /** Required for every non-native asset. */
  assetIssuer?: string;
  networkPassphrase?: string;
  msg?: string;
}

/** True for a checksum-valid `G...`, `M...`, `C...` or `W...` address. */
export function isValidPayDestination(s: string): boolean {
  return isAccountIdLocal(s) || isMuxedAccountLocal(s) || isContractIdLocal(s) || isMuxedContractAddress(s);
}

/** Canonical SEP-0007 amount: no leading zeros, no trailing fraction zeros. */
export function normalizeSep7Amount(amount: string): string {
  const s = amount.trim();
  const m = /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(s);
  if (!m) throw new Error("amount must be a positive decimal with at most 7 fraction digits");
  const whole = m[1]!.replace(/^0+(?=\d)/, "");
  const frac = (m[2] ?? "").replace(/0+$/, "");
  if (/^0+$/.test(whole) && frac === "") throw new Error("amount must be greater than 0");
  return frac ? `${whole}.${frac}` : whole;
}

/** Stroops (7-decimal units) to a canonical SEP-0007 amount. */
export function stroopsToSep7Amount(stroops: string | bigint): string {
  return normalizeSep7Amount(plainE7(stroops));
}

/**
 * Builds `web+stellar:pay?destination=W...&amount=...&network_passphrase=...`.
 * Values are percent-encoded with `encodeURIComponent`, as SEP-0007 requires.
 */
export function buildSep0007PayUri(p: Sep0007PayParams): string {
  if (!isValidPayDestination(p.destination)) {
    throw new Error("destination must be a valid G..., M..., C... or W... address");
  }
  const params: [string, string][] = [
    ["destination", p.destination],
    ["amount", normalizeSep7Amount(p.amount)],
  ];
  const code = p.assetCode?.trim();
  if (code && !(code === "XLM" && !p.assetIssuer)) {
    if (code === "XLM") throw new Error("native XLM takes no asset_issuer");
    if (!/^[A-Za-z0-9]{1,12}$/.test(code)) throw new Error("asset_code must be 1 to 12 alphanumeric characters");
    if (!p.assetIssuer || !isAccountIdLocal(p.assetIssuer)) {
      throw new Error("asset_issuer must be a valid G... account for a non-native asset");
    }
    params.push(["asset_code", code], ["asset_issuer", p.assetIssuer]);
  } else if (p.assetIssuer) {
    throw new Error("asset_issuer needs an asset_code");
  }
  if (p.networkPassphrase) params.push(["network_passphrase", p.networkPassphrase]);
  if (p.msg) {
    if (p.msg.length > SEP7_MAX_MSG_LENGTH) throw new Error(`msg must be at most ${SEP7_MAX_MSG_LENGTH} characters`);
    params.push(["msg", p.msg]);
  }
  return `${SEP7_PAY_PREFIX}?${params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
}

/** Parses a `web+stellar:pay?...` URI into its decoded parameters. */
export function parseSep0007PayUri(uri: string): Record<string, string> {
  if (!uri.startsWith(`${SEP7_PAY_PREFIX}?`)) throw new Error("not a web+stellar:pay URI");
  const out: Record<string, string> = {};
  for (const part of uri.slice(SEP7_PAY_PREFIX.length + 1).split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const k = decodeURIComponent(eq < 0 ? part : part.slice(0, eq));
    out[k] = eq < 0 ? "" : decodeURIComponent(part.slice(eq + 1));
  }
  return out;
}
