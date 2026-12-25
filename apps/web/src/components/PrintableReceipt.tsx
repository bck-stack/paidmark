import { createPortal } from "react-dom";
import { fromE7, type InvoiceReceipt } from "@paidmark/sdk/browser";
import { currencyLabel, pct, usd } from "../format";
import { STATUS_LABEL } from "../receipts";

/**
 * Corporate receipt rendered only on paper. It is portaled to `<body>` so
 * the print stylesheet can hide the whole app (`body > :not(.print-only)`)
 * without leaving blank pages or clipped borders.
 */
export function PrintableReceipt({ receipt, names = {} }: { receipt: InvoiceReceipt; names?: Record<string, string> }) {
  const r = receipt;
  const currency = currencyLabel(r.invoiceCurrency);
  const released = r.milestones.reduce((a, m) => a + BigInt(m.payoutAmount), 0n);
  return createPortal(
    <div className="print-only" data-testid="print-receipt">
      <header className="pr-head">
        <div>
          <p className="pr-brand">Paidmark</p>
          <p className="pr-muted">Stablecoin invoicing and milestone escrow on Stellar</p>
        </div>
        <div className="pr-right">
          <p className="pr-title">Payment receipt</p>
          <p className="pr-muted">Invoice #{r.invoiceId}</p>
          <p className="pr-muted">Printed {new Date().toISOString().slice(0, 10)}</p>
        </div>
      </header>

      <table className="pr-table">
        <tbody>
          <tr>
            <th>Reference</th>
            <td>{r.reference}</td>
          </tr>
          <tr>
            <th>Status</th>
            <td>{STATUS_LABEL[r.status] ?? r.status}</td>
          </tr>
          <tr>
            <th>Invoice amount</th>
            <td>
              {fromE7(r.invoiceAmountE7, 2)} {currency}
            </td>
          </tr>
          <tr>
            <th>Settled</th>
            <td>
              {fromE7(r.fundedAmount, 7)} {r.paySymbol} at locked rate {fromE7(r.lockedFxRateE7, 7)} {r.paySymbol} per {currency}
              {r.lockedPayUsdE7 !== "0" ? ` (${usd(r.lockedPayUsdE7, 2)})` : ""}
            </td>
          </tr>
          {BigInt(r.discountAmount ?? 0) > 0n && (
            <tr>
              <th>Paid early</th>
              <td>
                {fromE7(r.discountAmount!, 7)} {r.paySymbol} returned to the client
              </td>
            </tr>
          )}
          {BigInt(r.lateFeeE7 ?? 0) > 0n && (
            <tr>
              <th>Late fee</th>
              <td>
                {fromE7(r.lateFeeE7!, 2)} {currency}, included in the settled amount
              </td>
            </tr>
          )}
          <tr>
            <th>Released</th>
            <td>
              {fromE7(released, 7)} {r.paySymbol}
            </td>
          </tr>
          <tr>
            <th>Deposit address</th>
            <td className="pr-mono">{r.muxedAddress} (CAP-84, no memo)</td>
          </tr>
          <tr>
            <th>Escrow contract</th>
            <td className="pr-mono">{r.escrowContractId}</td>
          </tr>
          {r.fundingTxHash && (
            <tr>
              <th>Funding tx</th>
              <td className="pr-mono">{r.fundingTxHash}</td>
            </tr>
          )}
          {r.document && (
            <tr>
              <th>Invoice document</th>
              <td className="pr-mono">SHA-256 {r.document}</td>
            </tr>
          )}
          <tr>
            <th>Network</th>
            <td>{r.network}</td>
          </tr>
        </tbody>
      </table>

      <h2 className="pr-h2">Milestone payouts</h2>
      {r.milestones.length === 0 ? (
        <p className="pr-muted">No milestone has been released yet.</p>
      ) : (
        <table className="pr-table">
          <thead>
            <tr>
              <th>Milestone</th>
              <th>Recipient</th>
              <th className="pr-num">Share</th>
              <th className="pr-num">Amount ({r.paySymbol})</th>
            </tr>
          </thead>
          <tbody>
            {r.milestones.flatMap((m) =>
              m.payouts.map((p) => (
                <tr key={`${m.milestoneIndex}-${p.recipient}`}>
                  <td>
                    {m.milestoneIndex + 1}. {m.label}
                    <span className="pr-sub">ledger {m.releasedLedger}</span>
                    {m.txHash && <span className="pr-sub pr-mono">tx {m.txHash}</span>}
                  </td>
                  <td className="pr-mono">
                    {names[p.recipient] && <span className="pr-name">{names[p.recipient]}</span>}
                    {p.recipient}
                  </td>
                  <td className="pr-num">{pct(p.bps)}</td>
                  <td className="pr-num">{fromE7(p.amount, 7)}</td>
                </tr>
              )),
            )}
          </tbody>
        </table>
      )}
      <p className="pr-foot">
        Verifiable on Stellar Expert (Testnet). Amounts in stroops are exact on-chain values; the last recipient of each release absorbs
        rounding so no funds are stranded. Testnet assets have no monetary value.
      </p>
    </div>,
    document.body,
  );
}
