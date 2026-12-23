/**
 * Ceiling on invoices the Testnet demo sponsor pays for. `fund-demo` (the
 * demo payer passkey), the `simulate-external` reconcile (the server-held
 * external wallet) and sponsor top-ups for a visitor's own passkey all spend
 * the sponsor's Testnet funds, so they only run for invoices of at most
 * 50 EUR or 55 USD. Larger invoices still work when the payer brings its own
 * Testnet funds.
 */
import { HttpError } from "./types.js";

/** Largest `invoice_amount_e7` the sponsor funds, per on-chain invoice currency symbol. */
export const DEMO_FUNDING_CAP_E7: Readonly<Record<string, bigint>> = {
  /** Real EUR/USD (Reflector fiat feed), the ticker of every new EUR invoice. */
  EUR: 500_000_000n,
  /** Legacy ticker of EUR invoices created before the fiat feed. */
  EURC: 500_000_000n,
  USDC: 550_000_000n,
};

export const DEMO_AMOUNT_LIMIT_MESSAGE =
  "Demo payer funding is capped at 50 EUR (55 USD); pay larger invoices with your own passkey or external wallet";

/** True when the sponsor may fund an invoice of `amountE7` in `currencySymbol` (`EUR`, legacy `EURC`, or `USDC`). */
export function withinDemoFundingCap(currencySymbol: string, amountE7: string | bigint): boolean {
  const cap = DEMO_FUNDING_CAP_E7[currencySymbol];
  if (cap === undefined) return false;
  let amount: bigint;
  try {
    amount = BigInt(amountE7);
  } catch {
    return false;
  }
  return amount >= 0n && amount <= cap;
}

/** Throws 400 `DemoAmountLimitExceeded` above the 50 EUR / 55 USD demo ceiling. */
export function assertDemoFundingCap(inv: { invoice_currency: string; invoice_amount_e7: string }, message: string = DEMO_AMOUNT_LIMIT_MESSAGE): void {
  if (!withinDemoFundingCap(inv.invoice_currency, inv.invoice_amount_e7)) {
    throw new HttpError(400, message, "DemoAmountLimitExceeded");
  }
}
