import { fromE7, symbolToCurrency } from "@paidmark/sdk/browser";

export const usd = (e7: string | number | bigint, digits = 4): string => `$${fromE7(e7, digits)}`;

export const amount = (stroops: string | number | bigint, symbol: string, digits = 4): string => `${fromE7(stroops, digits)} ${symbol}`;

export const currencyLabel = (symbol: string): string => symbolToCurrency(symbol) ?? symbol;

export const pct = (bps: number): string => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;

/** A period such as `decision_secs`: whole days when it is some, else hours. */
export function periodLabel(secs: string | number): string {
  const hours = Math.round(Number(secs) / 3600);
  const [n, unit] = hours >= 48 && hours % 24 === 0 ? [hours / 24, "day"] : [hours, "hour"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** Unix seconds as the reader's own day and time, "3 Jan, 14:05". */
export const dayTime = (secs: string | number): string =>
  new Date(Number(secs) * 1000).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export const cpu = (n: number | null | undefined): string => (n ? n.toLocaleString("en-US") : "n/a");

export const xlmFromStroops = (n: number | null | undefined): string => (n === null || n === undefined ? "n/a" : `${(n / 1e7).toFixed(4)} XLM`);

/** How an invoice was paid, from its on-chain `funding_method`. */
export function fundingLabel(method: string): string {
  switch (method) {
    case "None":
      return "not funded";
    case "DepositBox":
      return "plain transfer to the payer's deposit address";
    case "DirectReconcile":
      return "plain transfer to W..., matched by the arbiter";
    default:
      return "deposit_for_invoice to W...";
  }
}

/** "1,5" is one and a half to much of the world. "1,000" stays as it is: it could mean either number. */
export const plainDecimal = (text: string): string => text.trim().replace(/^(\d+),(\d{1,2})$/, "$1.$2");
