import type { InvoiceJson } from "./deployment.js";

/**
 * The invoice as it reads when it is paid in `symbol`; null for a token it
 * does not accept. The two tokens change places, as they do on the ledger
 * when the payment arrives.
 */
export function paidIn<T extends InvoiceJson>(inv: T, symbol: string): T | null {
  if (inv.pay_symbol === symbol) return inv;
  const option = inv.also_accepts.find((o) => o.symbol === symbol);
  if (!option) return null;
  const first = { symbol: inv.pay_symbol, token: inv.pay_token, quoted_pay_amount_stroops: inv.quoted_pay_amount_stroops, quoted_fx_rate_e7: inv.quoted_fx_rate_e7 };
  return {
    ...inv,
    pay_symbol: option.symbol,
    pay_token: option.token,
    quoted_pay_amount_stroops: option.quoted_pay_amount_stroops,
    quoted_fx_rate_e7: option.quoted_fx_rate_e7,
    also_accepts: inv.also_accepts.map((o) => (o === option ? first : o)),
  };
}

/** Every token the invoice accepts, the first one first. */
export function acceptedSymbols(inv: InvoiceJson): string[] {
  return [inv.pay_symbol, ...inv.also_accepts.map((o) => o.symbol)];
}
