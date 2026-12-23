/**
 * SDF Test Anchor (`testanchor.stellar.org`) helpers. Browser safe.
 *
 * SEP-1 `stellar.toml` discovery, SEP-45 (web authentication for contract
 * accounts) and SEP-24 (interactive deposit and withdrawal) endpoints.
 * Signing a SEP-45 challenge needs the Stellar SDK, so it lives in the API
 * (`apps/api/src/anchor.ts`); a passkey account signs the 32-byte
 * authorization payload of its own entry as a WebAuthn challenge.
 */

export const TEST_ANCHOR_DOMAIN = "testanchor.stellar.org";

export interface AnchorToml {
  networkPassphrase: string | null;
  signingKey: string | null;
  webAuthEndpoint: string | null;
  webAuthForContractsEndpoint: string | null;
  webAuthContractId: string | null;
  transferServerSep24: string | null;
  kycServer: string | null;
}

/** Reads top-level `KEY = "value"` pairs of a `stellar.toml`. */
export function parseTomlStrings(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) break;
    const m = /^([A-Z0-9_]+)\s*=\s*"([^"]*)"\s*(#.*)?$/.exec(line);
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

export function parseAnchorToml(text: string): AnchorToml {
  const t = parseTomlStrings(text);
  return {
    networkPassphrase: t.NETWORK_PASSPHRASE ?? null,
    signingKey: t.SIGNING_KEY ?? null,
    webAuthEndpoint: t.WEB_AUTH_ENDPOINT ?? null,
    webAuthForContractsEndpoint: t.WEB_AUTH_FOR_CONTRACTS_ENDPOINT ?? null,
    webAuthContractId: t.WEB_AUTH_CONTRACT_ID ?? null,
    transferServerSep24: t.TRANSFER_SERVER_SEP0024 ?? null,
    kycServer: t.KYC_SERVER ?? null,
  };
}

export interface Sep24AssetInfo {
  enabled: boolean;
  min_amount?: number;
  max_amount?: number;
}

export interface Sep24Info {
  deposit?: Record<string, Sep24AssetInfo>;
  withdraw?: Record<string, Sep24AssetInfo>;
  fee?: { enabled: boolean };
}

/** Deposit and withdraw limits of one asset from SEP-24 `/info`. */
export function sep24AssetLimits(info: Sep24Info, assetCode: string): { deposit: Sep24AssetInfo | null; withdraw: Sep24AssetInfo | null } {
  return { deposit: info.deposit?.[assetCode] ?? null, withdraw: info.withdraw?.[assetCode] ?? null };
}

/** Claims of a JWT payload, without verifying it (display only). */
export function decodeJwtClaims(token: string): Record<string, unknown> | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const json = typeof atob === "function" ? atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)) : "";
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}
