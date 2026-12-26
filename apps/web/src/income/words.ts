import { plainDecimal } from "../format";

/** Dollars in plain digits: whole amounts without cents. */
export function dollars(usdE7: bigint | string): string {
  const cents = BigInt(usdE7) / 100_000n;
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+$)/g, ",");
  const rest = cents % 100n;
  return `$${whole}${rest ? `.${rest.toString().padStart(2, "0")}` : ""}`;
}

/** "$1,500", "1500.5" or "1 500" as 7-decimal dollars; null for anything else. */
export function parseDollars(text: string): bigint | null {
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(plainDecimal(text.replace(/[$\s]/g, "")).replace(/,(?=\d{3}(?:\D|$))/g, ""));
  if (!m) return null;
  const value = BigInt(m[1]!) * 10_000_000n + BigInt((m[2] ?? "").padEnd(2, "0")) * 100_000n;
  return value > 0n ? value : null;
}

/** The largest round amount that is not above the sum: 87.41 gives 80, 1,234 gives 1,200. */
export function roundBelow(usdE7: bigint): bigint {
  const whole = usdE7 / 10_000_000n;
  if (whole < 1n) return 0n;
  const step = 10n ** BigInt(Math.max(0, whole.toString().length - (whole < 100n ? 1 : 2)));
  return (whole / step) * step * 10_000_000n;
}

export const day = (unix: number): string => new Date(unix * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** The sentence of a proof. The contract counts paying accounts; it cannot know which people hold them. */
export const sentence = (s: { minUsdE7: bigint | string; since: number; minPayers: number }): string =>
  `Paid at least ${dollars(s.minUsdE7)} since ${day(s.since)}${s.minPayers > 1 ? `, by at least ${s.minPayers} different accounts` : ""}.`;

/** Midnight UTC, `months` ago. */
export function monthsAgo(months: number, now = new Date()): number {
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return first.setUTCDate(Math.min(now.getUTCDate(), last)) / 1000;
}

/** The words after `#for=` stay in the reader's browser. */
export const proofLink = (origin: string, id: number, purpose: string): string => `${origin}/?view=proof&id=${id}#for=${encodeURIComponent(purpose)}`;
export const purposeOf = (hash: string): string | null => new URLSearchParams(hash.replace(/^#/, "")).get("for");
