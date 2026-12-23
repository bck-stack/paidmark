import { fromE7, symbolToCurrency } from "@paidmark/sdk/browser";

export const usd = (e7: string | number | bigint, digits = 4): string => `$${fromE7(e7, digits)}`;

export const amount = (stroops: string | number | bigint, symbol: string, digits = 4): string => `${fromE7(stroops, digits)} ${symbol}`;

export const currencyLabel = (symbol: string): string => symbolToCurrency(symbol) ?? symbol;

export const pct = (bps: number): string => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;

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
