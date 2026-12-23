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

/** One SEP-24 transaction as the anchor reports it. */
export interface Sep24Transaction {
  id: string;
  kind: string;
  status: string;
  message?: string;
  amount_in?: string;
  amount_in_asset?: string;
  amount_out?: string;
  amount_out_asset?: string;
  from?: string;
  to?: string;
  withdraw_anchor_account?: string;
  withdraw_memo?: string;
  withdraw_memo_type?: string;
  stellar_transaction_id?: string;
}

/** SEP-24 statuses after which nothing changes any more. */
export const SEP24_FINAL_STATUSES = ["completed", "refunded", "expired", "error", "no_market", "too_small", "too_large"];

/** The USDC transfer that completes a SEP-24 withdrawal. */
export interface WithdrawalTransfer {
  /** Anchor account that collects the USDC. */
  anchorAccount: string;
  /** Memo id of this withdrawal, carried inside the muxed destination address. */
  memoId: string;
  amountStroops: string;
}

/**
 * Reads the transfer a withdrawal waits for. Throws unless the anchor asks
 * `account` for `asset` right now and identifies the payment by a memo id: a
 * contract account sends no classic memo, so the id has to fit an `M...` address.
 */
export function withdrawalTransfer(tx: Sep24Transaction, account: string, asset: string): WithdrawalTransfer {
  if (tx.kind !== "withdrawal") throw new Error(`transaction ${tx.id} is a ${tx.kind}, not a withdrawal`);
  if (tx.status !== "pending_user_transfer_start") throw new Error(`the anchor is not waiting for a transfer (status ${tx.status})`);
  if (tx.from !== undefined && tx.from !== account) throw new Error(`this withdrawal belongs to ${tx.from}`);
  if (tx.amount_in_asset !== `stellar:${asset}`) throw new Error(`the anchor asks for ${tx.amount_in_asset ?? "an unknown asset"}, not ${asset}`);
  if (!tx.withdraw_anchor_account || !/^G[A-Z2-7]{55}$/.test(tx.withdraw_anchor_account)) throw new Error("the anchor named no G... account to pay");
  if (tx.withdraw_memo_type !== "id" || !/^\d{1,20}$/.test(tx.withdraw_memo ?? "")) throw new Error("the anchor did not give a memo id");
  const m = /^(\d{1,9})(?:\.(\d{1,7}))?$/.exec(tx.amount_in ?? "");
  const amount = m ? BigInt(m[1]!) * 10_000_000n + BigInt((m[2] ?? "").padEnd(7, "0")) : 0n;
  if (amount <= 0n) throw new Error(`invalid amount ${tx.amount_in}`);
  return { anchorAccount: tx.withdraw_anchor_account, memoId: tx.withdraw_memo!, amountStroops: amount.toString() };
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
