/** Which sellers this browser has paid. Stays on the device; the page uses it to recognise a changed account. */
const KEY = "paidmark.paid-sellers";
const MAX = 200;

export interface PaidSeller {
  account: string;
  /** The website that confirmed the account when it was paid. */
  site: string | null;
  lastInvoice: string;
}

function all(): PaidSeller[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? (v as PaidSeller[]) : [];
  } catch {
    return [];
  }
}

export function rememberPaidSeller(account: string, site: string | null, invoiceId: string): void {
  const known = all().find((s) => s.account === account);
  const entry: PaidSeller = { account, site: site ?? known?.site ?? null, lastInvoice: invoiceId };
  try {
    localStorage.setItem(KEY, JSON.stringify([entry, ...all().filter((s) => s.account !== account)].slice(0, MAX)));
  } catch {
    /* Private windows may refuse storage; the page then says nothing about earlier payments. */
  }
}

export type SellerHistory =
  | { kind: "known"; lastInvoice: string }
  /** This website was paid before, at another account. */
  | { kind: "moved"; before: string; lastInvoice: string }
  /** Other sellers were paid from here, this one never. */
  | { kind: "new" }
  | { kind: "empty" };

export function sellerHistory(account: string, site: string | null): SellerHistory {
  const paid = all();
  const same = paid.find((s) => s.account === account);
  if (same) return { kind: "known", lastInvoice: same.lastInvoice };
  const moved = site ? paid.find((s) => s.site === site) : undefined;
  if (moved) return { kind: "moved", before: moved.account, lastInvoice: moved.lastInvoice };
  return { kind: paid.length ? "new" : "empty" };
}
