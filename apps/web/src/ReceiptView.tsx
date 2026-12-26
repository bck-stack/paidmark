import { useCallback, useEffect, useState } from "react";
import { fromE7, type InvoiceReceipt } from "@paidmark/sdk/browser";
import { api, explorerContract, type AppState, type ReceiptInfo } from "./api";
import { accountNames } from "./accounts";
import { PageShell } from "./components/Header";
import { PrintableReceipt } from "./components/PrintableReceipt";
import { AddressLink, Badge, Button, CopyButton, ErrorNote, KV, TxLink } from "./components/ui";
import { currencyLabel, fundingLabel, pct, usd } from "./format";
import { useAmount, useMode } from "./mode";
import { verifyReceiptIntegrity, type ReceiptVerdict } from "./receiptVerify";
import { STATUS_LABEL, bookkeepingCsvFor, download, receiptLink } from "./receipts";

type Verdict = ReceiptVerdict;

/**
 * Frozen shareable receipt (`/?receipt=<id>`): the canonical receipt, its
 * SHA-256 fingerprint and the Stellar Expert transactions, plus a check that
 * recomputes the fingerprint in the browser from fresh on-chain reads.
 */
export function ReceiptView({ invoiceId, state }: { invoiceId: number; state: AppState | null }) {
  const { mode } = useMode();
  const money = useAmount();
  const [info, setInfo] = useState<ReceiptInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [csvBusy, setCsvBusy] = useState(false);
  const [verdict, setVerdict] = useState<Verdict | null>(null);

  const load = useCallback(async () => {
    try {
      setInfo(await api.receipt(invoiceId));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [invoiceId]);

  useEffect(() => {
    void load();
    document.title = `Verified receipt #${invoiceId} | Paidmark`;
  }, [load, invoiceId]);

  const verify = async () => {
    if (!info) return;
    setBusy(true);
    setVerdict(null);
    try {
      // Fresh get_invoice + get_receipts reads; the canonical receipt is rebuilt here, not taken from the server.
      const detail = await api.invoice(invoiceId);
      setVerdict(await verifyReceiptIntegrity({ info, detail, invoiceId, expectedEscrow: state?.deployment.contracts.escrow.contractId }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const downloadCsv = async () => {
    if (!info) return;
    setCsvBusy(true);
    try {
      const detail = await api.invoice(invoiceId);
      download(`paidmark-invoice-${info.receipt.invoiceId}-bookkeeping.csv`, "text/csv", bookkeepingCsvFor([detail]));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCsvBusy(false);
    }
  };

  if (!info) {
    return (
      <PageShell>
        <div className="rounded-xl border border-line bg-white p-8 text-[14px] text-ink-faint" data-testid="receipt-loading">
          {error ? <ErrorNote error={error} /> : `Loading receipt #${invoiceId} from Stellar Testnet...`}
        </div>
      </PageShell>
    );
  }

  const r = info.receipt;
  const currency = currencyLabel(r.invoiceCurrency);
  const names = accountNames(state);
  const printable: InvoiceReceipt = {
    invoiceId: r.invoiceId,
    reference: r.reference,
    escrowContractId: r.escrowContractId,
    muxedAddress: r.muxedAddress,
    network: "Stellar Testnet (Protocol 30)",
    invoiceCurrency: r.invoiceCurrency,
    invoiceAmountE7: r.invoiceAmountE7,
    paySymbol: r.paySymbol,
    fundedAmount: r.fundedStroops,
    lockedFxRateE7: r.lockedFxRateE7,
    lockedPayUsdE7: r.lockedPayUsdE7,
    fundedLedger: r.fundedLedger,
    status: r.status,
    fundingTxHash: info.txs.funding ?? undefined,
    milestones: r.milestones.flatMap((m) =>
      m.receipt
        ? [
            {
              milestoneIndex: m.index,
              label: m.label,
              payoutAmount: m.receipt.payoutStroops,
              payoutUsdE7: m.receipt.payoutUsdE7,
              releasedAt: Number(m.receipt.releasedAt),
              releasedLedger: m.receipt.releasedLedger,
              txHash: info.txs.releases[String(m.index)],
              payouts: m.receipt.payouts,
            },
          ]
        : [],
    ),
  };

  return (
    <PageShell>
      <PrintableReceipt receipt={printable} names={names} />
      <article className="overflow-hidden rounded-xl border border-line bg-white shadow-sm" data-testid="receipt-view">
        <div className="border-b border-line px-6 py-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[12px] font-semibold uppercase tracking-[0.12em] text-ink-faint">Verified receipt, invoice #{r.invoiceId}</p>
              <h1 className="mt-1 text-[20px] font-bold tracking-tight break-anywhere">{r.reference}</h1>
            </div>
            <Badge tone={r.status === "Completed" ? "forest" : r.status === "Refunded" ? "brick" : "cobalt"}>{STATUS_LABEL[r.status] ?? r.status}</Badge>
          </div>
          <p className="num mt-4 text-[30px] leading-none font-bold tracking-tight">
            {fromE7(r.invoiceAmountE7, 2)} {currency}
          </p>
          <p className="num mt-2 text-[14px] text-ink-soft">
            Settled {money(r.fundedStroops, 7)} {r.paySymbol} at a locked {fromE7(r.lockedFxRateE7, 7)} {r.paySymbol} per {currency} ({usd(r.lockedPayUsdE7, 2)})
          </p>
        </div>

        <section className="border-b border-line px-6 py-5">
          <p className="text-[12px] font-semibold uppercase tracking-wide text-ink-faint">
            {mode === "plain" ? "Tamper-proof receipt fingerprint (SHA-256)" : "Canonical SHA-256 Receipt Fingerprint"}
          </p>
          <p className="mono mt-1 text-[13px] break-anywhere" data-testid="receipt-sha256">
            {info.sha256}
          </p>
          <p className="mt-1 text-[12px] text-ink-faint">
            {mode === "plain"
              ? "Change one cent or one recipient and this code changes completely. Check it yourself below; nothing has to be trusted."
              : `${info.version}: SHA-256 over the canonical JSON (sorted keys, no whitespace) of get_invoice + get_receipts, the locally derived W... address and the split lines.`}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button variant="forest" onClick={verify} busy={busy} testId="verify-receipt">
              Verify SHA-256 in Browser
            </Button>
            <CopyButton text={receiptLink(r.invoiceId)} label="Copy Receipt Link" testId="copy-receipt-link" />
            <Button variant="secondary" onClick={() => window.print()} testId="print-receipt-button">
              Print Receipt
            </Button>
            <Button variant="secondary" onClick={() => void downloadCsv()} busy={csvBusy} testId="download-receipt-csv">
              Download Bookkeeping CSV
            </Button>
            <Button variant="secondary" onClick={() => download(`paidmark-receipt-${r.invoiceId}.json`, "application/json", info.canonicalJson)}>
              Download Canonical JSON
            </Button>
          </div>
          {verdict && (
            <div
              className={`mt-3 rounded-lg border p-3 text-[13px] ${verdict.ok ? "border-forest/30 bg-forest-wash text-forest" : "border-brick/30 bg-brick-wash text-brick"}`}
              data-testid="receipt-verdict"
            >
              <p className="text-[14px] font-bold">{verdict.ok ? "RECEIPT INTEGRITY VERIFIED" : "RECEIPT INTEGRITY MISMATCH"}</p>
              <ul className="mt-1 space-y-0.5">
                {verdict.steps.map((s) => (
                  <li key={s.label}>
                    {s.ok ? "PASS" : "FAIL"}: {s.label}
                  </li>
                ))}
              </ul>
              <p className="mono mt-1 text-[11px] break-anywhere">browser sha256 {verdict.local}</p>
              {!verdict.ok && <p className="mt-1 text-[12px]">If a milestone was released after this page loaded, reload it to get the new fingerprint.</p>}
            </div>
          )}
          <ErrorNote error={error} />
        </section>

        <section className="grid gap-5 border-b border-line px-6 py-5 sm:grid-cols-2">
          <div className="min-w-0 divide-y divide-line">
            <KV k="Escrow contract" v={<a className="mono text-[12px] text-cobalt hover:underline" href={explorerContract(r.escrowContractId)} target="_blank" rel="noreferrer">{r.escrowContractId.slice(0, 6)}...{r.escrowContractId.slice(-6)}</a>} />
            <KV k="Network" v="Stellar Testnet (Protocol 30)" />
            <KV k="Payer" v={r.payer ? <AddressLink address={r.payer} /> : "none"} />
            <KV k="Funding" v={fundingLabel(r.fundingMethod)} />
            <KV k="Funded ledger" v={r.fundedLedger.toLocaleString("en-US")} />
            <KV k="Funded stroops" v={r.fundedStroops} />
            <KV k="Released / refunded" v={`${r.releasedStroops} / ${r.refundedStroops}`} />
          </div>
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">CAP-84 W... deposit address</p>
            <p className="mono mt-1 text-[11px] break-anywhere" data-testid="receipt-muxed">
              {r.muxedAddress}
            </p>
            <p className="mt-3 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Stellar Expert transactions</p>
            <ul className="mt-1 space-y-1 text-[12px]" data-testid="receipt-txs">
              {info.txs.funding && (
                <li>
                  Funding: <TxLink hash={info.txs.funding} />
                </li>
              )}
              {Object.entries(info.txs.releases)
                .sort(([a], [b]) => Number(a) - Number(b))
                .map(([idx, h]) => (
                  <li key={idx}>
                    Milestone {Number(idx) + 1} release: <TxLink hash={h} />
                  </li>
                ))}
              {!info.txs.funding && Object.keys(info.txs.releases).length === 0 && <li className="text-ink-faint">No relayed tx hashes recorded by this server.</li>}
            </ul>
          </div>
        </section>

        <section className="px-6 py-5">
          <p className="mb-2 text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Milestone receipts and split lines</p>
          <ol className="space-y-2" data-testid="receipt-milestones">
            {r.milestones.map((m) => (
              <li key={m.index} className="rounded-lg border border-line px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
                  <span className="font-semibold">
                    {m.index + 1}. {m.label} <span className="num font-normal text-ink-faint">({pct(m.bps)})</span>
                  </span>
                  {m.receipt ? (
                    <span className="num text-ink-soft">
                      {money(m.receipt.payoutStroops, 7)} {r.paySymbol} at ledger {m.receipt.releasedLedger}
                    </span>
                  ) : (
                    <Badge tone="muted">Not released</Badge>
                  )}
                </div>
                {m.receipt && (
                  <ul className="mt-2 space-y-1">
                    {m.receipt.payouts.map((p) => (
                      <li key={p.recipient} className="flex items-center justify-between gap-3 text-[12px]">
                        <span className="min-w-0 truncate">
                          {names[p.recipient] && <span className="mr-1 font-semibold">{names[p.recipient]}</span>}
                          <AddressLink address={p.recipient} head={5} tail={4} />
                        </span>
                        <span className="num shrink-0">
                          {pct(p.bps)} = {p.amount} stroops
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ol>
          <p className="mt-3 text-[11px] text-ink-faint">Generated {info.generatedAt.replace("T", " ").slice(0, 19)} UTC. Testnet assets have no monetary value.</p>
        </section>
      </article>
    </PageShell>
  );
}
