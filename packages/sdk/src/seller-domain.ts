/**
 * Which website stands behind a seller's Stellar account. A website lists the
 * accounts it controls in `https://<domain>/.well-known/stellar.toml` under
 * `ACCOUNTS` (SEP-1), so only somebody who can edit the site can vouch for an
 * account. An invoice that names a site which does not list its creator is
 * not from that site.
 */
const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$/;

/** `https://Studio.example/` and `studio.example` both give `studio.example`; null when it is no public host name. */
export function normalizeDomain(raw: string): string | null {
  const host = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  return DOMAIN.test(host) && !/\.(localhost|local|internal|test|invalid)$/.test(host) ? host : null;
}

/** The accounts a `stellar.toml` lists: `G...` accounts and `C...` contract accounts. */
export function tomlAccounts(toml: string): string[] {
  const top = toml.split(/^\s*\[/m)[0]!.replace(/#.*$/gm, "");
  const list = /^\s*ACCOUNTS\s*=\s*\[([^\]]*)\]/m.exec(top)?.[1] ?? "";
  return list.match(/\b[GC][A-Z2-7]{55}\b/g) ?? [];
}

/** The lines a seller adds to its `stellar.toml`. */
export function sellerToml(accounts: string[], networkPassphrase = "Test SDF Network ; September 2015"): string {
  return `NETWORK_PASSPHRASE = "${networkPassphrase}"\nACCOUNTS = [${accounts.map((a) => `"${a}"`).join(", ")}]\n`;
}

/**
 * `verified`: the site lists the account. `mismatch`: it does not, or has no
 * such list, or does not exist. `unreachable`: the site is down or too slow to
 * say. `none`: the seller names no site.
 */
export type SellerStatus = "verified" | "mismatch" | "unreachable" | "none";

export interface SellerCheck {
  account: string;
  domain: string | null;
  status: SellerStatus;
  /** Why the list could not be read. */
  reason: string | null;
}
