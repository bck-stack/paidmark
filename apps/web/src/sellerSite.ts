import { normalizeDomain } from "@paidmark/sdk/browser";

const KEY = "paidmark.seller-sites";

function all(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

/** The website this browser's seller has confirmed for `account`. */
export const sellerSiteOf = (account: string | null | undefined): string | null => (account ? (all()[account] ?? null) : null);

export function rememberSellerSite(account: string, domain: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...all(), [account]: domain }));
  } catch {
    /* Private windows may refuse storage; the links then carry no website. */
  }
}

/** The website a payment link names (`&from=studio.example`). */
export function namedSite(search: string = window.location.search): string | null {
  const raw = new URLSearchParams(search).get("from");
  return raw ? normalizeDomain(raw) : null;
}
