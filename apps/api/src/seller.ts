import { type SellerCheck, tomlAccounts } from "@paidmark/sdk";
import { NoSuchFile } from "./delivery.js";

/** Reads `https://<domain>/.well-known/stellar.toml`; throws with a readable reason. */
export type TomlReader = (domain: string) => Promise<string>;

const GOOD_FOR_MS = 5 * 60_000;
/** A seller who has just fixed the file should not wait long. */
const BAD_FOR_MS = 15_000;
const MAX_DOMAINS = 500;

/** Checks which website vouches for a seller's account (SEP-1 `ACCOUNTS`). */
export class SellerDomains {
  private readonly cache = new Map<string, { until: number; accounts: string[] | null; reason: string | null }>();

  constructor(
    private readonly read: TomlReader,
    /** `home_domain` a classic account set on the ledger, or null. */
    private readonly homeDomain: (account: string) => Promise<string | null> = async () => null,
    private readonly now: () => number = Date.now,
  ) {}

  private async accountsOf(domain: string): Promise<{ accounts: string[] | null; reason: string | null }> {
    const hit = this.cache.get(domain);
    if (hit && hit.until > this.now()) return hit;
    let entry: { accounts: string[] | null; reason: string | null };
    try {
      entry = { accounts: tomlAccounts(await this.read(domain)), reason: null };
    } catch (e) {
      // A site without the file vouches for nobody. Only a site in trouble leaves the question open.
      entry = { accounts: e instanceof NoSuchFile ? [] : null, reason: e instanceof Error ? e.message : String(e) };
    }
    this.cache.delete(domain);
    this.cache.set(domain, { ...entry, until: this.now() + (entry.accounts ? GOOD_FOR_MS : BAD_FOR_MS) });
    if (this.cache.size > MAX_DOMAINS) this.cache.delete(this.cache.keys().next().value!);
    return entry;
  }

  /** `domain` is what the payment link names; without one, the account's own `home_domain` counts. */
  async check(account: string, named: string | null, fresh = false): Promise<SellerCheck> {
    const domain = named ?? (account.startsWith("G") ? await this.homeDomain(account) : null);
    if (!domain) return { account, domain: null, status: "none", reason: null };
    if (fresh) this.cache.delete(domain);
    const { accounts, reason } = await this.accountsOf(domain);
    return { account, domain, status: accounts === null ? "unreachable" : accounts.includes(account) ? "verified" : "mismatch", reason };
  }
}
