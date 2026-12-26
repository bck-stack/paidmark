import { useEffect, useMemo, useState } from "react";
import { PAIDMARK_BATCH_MAX_ROWS, batchCsv, fromE7, plainE7, toE7, type BatchInvoiceRow, type FxQuoteJson } from "@paidmark/sdk/browser";
import { api, payOptions, type AppState, type PayAsset } from "../api";
import { AddressLink, Badge, Button, Card, CardHeader, ErrorNote, KV, PayLinkButtons, Segmented, TxLink, inputBase } from "../components/ui";
import { plainDecimal, usd } from "../format";
import { download, payLink } from "../receipts";
import { rememberIssued } from "../ownInvoices";

interface PayrollRow {
  name: string;
  recipient: string;
  amount: string;
  created?: BatchInvoiceRow;
  failed?: string;
}

const CONTRACTOR_BPS = 8000;
const TAX_RESERVE_BPS = 2000;
const MAX_ROWS = PAIDMARK_BATCH_MAX_ROWS;
const AMOUNT_RE = /^\d{1,9}(\.\d{1,7})?$/;
const ADDRESS_RE = /^[GC][A-Z2-7]{55}$/;

function rowError(r: PayrollRow, taxVault: string): string | null {
  const amt = plainDecimal(r.amount);
  if (!r.name.trim()) return "name required";
  if (!AMOUNT_RE.test(amt) || Number(amt) <= 0) return "positive amount required";
  if (!ADDRESS_RE.test(r.recipient)) return "payout address must be a G... or C... address";
  if (r.recipient === taxVault) return "payout address must differ from the tax reserve";
  return null;
}

/**
 * Multi-contractor payroll: one invoice per contractor, each with its own
 * CAP-84 W... address, an 80% contractor / 20% tax reserve split and a single
 * 100% Delivery milestone.
 */
export function PayrollBatch({ state, onCreated }: { state: AppState | null; onCreated: () => void }) {
  const [rows, setRows] = useState<PayrollRow[]>([]);
  const [currency, setCurrency] = useState<"EUR" | "USD">("EUR");
  const [pay, setPay] = useState<PayAsset>("USDC");
  const [quote, setQuote] = useState<(FxQuoteJson & { cpuInstructions: number }) | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const accounts = state?.deployment.accounts;
  const taxVault = state?.demoStudio.taxVault ?? "";
  const results = useMemo(() => rows.flatMap((r) => (r.created ? [r.created] : [])), [rows]);
  const remainingCount = rows.filter((r) => !r.created).length;
  const started = results.length > 0 || rows.some((r) => Boolean(r.failed));

  const loadPreset = () => {
    if (!state || !accounts) return;
    // Testnet preset: payout addresses are existing demo accounts so releases
    // succeed; replace them with each contractor's own address.
    setCurrency("EUR");
    setPay("USDC");
    setRows([
      { name: "Elena K. - Berlin", recipient: state.demoStudio.contractor, amount: "10" },
      { name: "Kenji T. - Tokyo", recipient: accounts.externalPayer, amount: "8" },
      { name: "Maya R. - Toronto", recipient: state.demoStudio.studioOps, amount: "6" },
    ]);
    setProgress(null);
    setError(null);
  };

  const errors = rows.map((r) => rowError(r, taxVault));
  const valid = rows.length > 0 && errors.every((e) => e === null);
  const totalE7 = useMemo(
    () =>
      rows.reduce((a, r) => {
        const amt = plainDecimal(r.amount);
        return AMOUNT_RE.test(amt) ? a + toE7(amt) : a;
      }, 0n),
    [rows],
  );

  useEffect(() => {
    if (totalE7 <= 0n) {
      setQuote(null);
      return;
    }
    const t = setTimeout(() => {
      api
        .quote(currency, plainE7(totalE7), pay)
        .then(setQuote)
        .catch(() => setQuote(null));
    }, 350);
    return () => clearTimeout(t);
  }, [totalE7, currency, pay]);

  const update = (i: number, patch: Partial<PayrollRow>) =>
    setRows((prev) => prev.map((r, j) => (j === i ? { ...r, ...patch, failed: undefined } : r)));

  const createBatch = async () => {
    if (!valid || remainingCount === 0) return;
    setBusy(true);
    setError(null);
    const working = rows.map((r) => (r.created ? r : { ...r, failed: undefined }));
    setRows(working);
    let done = working.filter((r) => Boolean(r.created)).length;
    setProgress({ done, total: working.length });
    for (const [i, r] of working.entries()) {
      if (r.created) continue;
      try {
        const c = await api.createInvoice({
          reference: `Payroll: ${r.name}`.slice(0, 64),
          currency,
          amount: plainDecimal(r.amount),
          pay,
          slippageBps: 150,
          expiryDays: 30,
          milestones: [{ label: "Delivery", bps: 10_000 }],
          splits: [
            { recipient: r.recipient, bps: CONTRACTOR_BPS },
            { recipient: taxVault, bps: TAX_RESERVE_BPS },
          ],
          payer: null,
        });
        const item: BatchInvoiceRow = {
          invoiceId: c.invoiceId,
          contractor: r.name,
          reference: `Payroll: ${r.name}`.slice(0, 64),
          currency,
          amount: r.amount,
          paySymbol: pay,
          quotedStroops: c.quote.pay_amount_stroops,
          contractorBps: CONTRACTOR_BPS,
          taxReserveBps: TAX_RESERVE_BPS,
          muxedAddress: c.muxedAddress,
          payLink: payLink(c.invoiceId),
          txHash: c.txHash,
        };
        if (state) rememberIssued(state.deployment.contracts.escrow.contractId, c.invoiceId);
        working[i] = { ...r, created: item, failed: undefined };
        done += 1;
        setRows([...working]);
        setProgress({ done, total: working.length });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        working[i] = { ...r, failed: msg };
        setRows([...working]);
        setError(`stopped after ${done}/${working.length}: ${msg}`);
        setBusy(false);
        return;
      }
    }
    onCreated();
    setBusy(false);
  };

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
      <Card>
        <CardHeader
          title="Payroll batch"
          subtitle="One invoice and one CAP-84 W... address per contractor. Split 80% contractor / 20% tax reserve, single 100% Delivery milestone."
        />
        <div className="space-y-4 p-5" data-testid="payroll-batch">
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="secondary" onClick={loadPreset} disabled={!accounts || busy} testId="load-payroll-preset">
              Load 3-Contractor Payroll Preset
            </Button>
            <Segmented
              value={currency}
              onChange={(c) => {
                setCurrency(c);
                if (c === "USD" && pay === "EURC") setPay("USDC");
              }}
              testIdPrefix="payroll-currency"
              options={[{ value: "EUR", label: "EUR" }, { value: "USD", label: "USD" }]}
            />
            <Segmented value={pay} onChange={setPay} testIdPrefix="payroll-pay" options={payOptions(currency)} />
          </div>

          {rows.length === 0 ? (
            <p className="rounded-lg border border-dashed border-line p-4 text-[13px] text-ink-faint">
              No contractors yet. Load the preset or add a row.
            </p>
          ) : (
            <div className="space-y-2" data-testid="payroll-rows">
              <div className="hidden grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_96px_28px] gap-2 text-[11px] font-semibold uppercase tracking-wide text-ink-faint sm:grid">
                <span>Contractor</span>
                <span>Payout address (80%)</span>
                <span className="text-right">{currency}</span>
                <span />
              </div>
              {rows.map((r, i) => {
                const locked = Boolean(r.created) || busy;
                return (
                <div key={i}>
                  <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_96px_28px] gap-2">
                    <input className={`${inputBase} min-w-0`} value={r.name} maxLength={48} disabled={locked} onChange={(e) => update(i, { name: e.target.value })} />
                    <input
                      className={`${inputBase} mono min-w-0 text-[12px]`}
                      value={r.recipient}
                      spellCheck={false}
                      disabled={locked}
                      onChange={(e) => update(i, { recipient: e.target.value.trim() })}
                    />
                    <input
                      className={`${inputBase} min-w-0 text-right`}
                      value={r.amount}
                      inputMode="decimal"
                      disabled={locked}
                      onChange={(e) => update(i, { amount: e.target.value.trim() })}
                    />
                    <button
                      type="button"
                      aria-label={`Remove ${r.name}`}
                      disabled={locked}
                      className="rounded-md text-[16px] text-ink-faint hover:text-brick disabled:opacity-40"
                      onClick={() => setRows(rows.filter((_, j) => j !== i))}
                    >
                      x
                    </button>
                  </div>
                  {started && (
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px]" data-testid={`payroll-row-status-${i}`}>
                      {r.created ? (
                        <Badge tone="forest">Created #{r.created.invoiceId}</Badge>
                      ) : r.failed ? (
                        <>
                          <Badge tone="brick">Failed</Badge>
                          <span className="text-brick">{r.failed}</span>
                        </>
                      ) : (
                        <Badge tone="muted">Pending</Badge>
                      )}
                    </div>
                  )}
                  {errors[i] && <p className="mt-0.5 text-[11px] text-brick">{errors[i]}</p>}
                </div>
                );
              })}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              variant="secondary"
              testId="add-contractor"
              disabled={rows.length >= MAX_ROWS || busy}
              onClick={() => setRows([...rows, { name: `Contractor ${rows.length + 1}`, recipient: accounts?.contractorPasskeyAccount ?? "", amount: "5" }])}
            >
              Add contractor
            </Button>
            <span className="text-[12px] text-ink-faint">
              Tax reserve (20%): {taxVault ? <AddressLink address={taxVault} /> : "loading"} Up to {MAX_ROWS} contractors at a time.
            </span>
          </div>

          <ErrorNote error={error} />
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={createBatch} busy={busy} disabled={!valid || busy || remainingCount === 0} testId="create-batch">
              {results.length > 0 && remainingCount > 0
                ? `Retry ${remainingCount} Remaining Row${remainingCount === 1 ? "" : "s"}`
                : "Create Batch Invoices on Testnet"}
            </Button>
            {progress && (
              <span data-testid="batch-progress">
                <Badge tone={progress.done === progress.total ? "forest" : "cobalt"}>
                  {progress.done}/{progress.total} created
                </Badge>
              </span>
            )}
          </div>
        </div>
      </Card>

      <div className="space-y-6">
        <Card>
          <CardHeader title="Total Payroll Summary" subtitle="Live obligation across all rows" />
          <div className="p-5" data-testid="payroll-summary">
            <p className="num text-[28px] font-bold tracking-tight">
              {fromE7(totalE7, 2)} <span className="text-[16px] text-ink-soft">{currency}</span>
            </p>
            {quote ? (
              <>
                <p className="num text-[14px] text-ink-soft">
                  = <span className="font-semibold text-ink">{fromE7(quote.pay_amount_stroops, 4)} {pay}</span> ({usd(quote.invoice_usd_e7, 2)})
                </p>
                <div className="mt-3 divide-y divide-line">
                  <KV k="Contractors" v={rows.length} />
                  <KV k={`Contractor payouts (80%)`} v={`${fromE7((totalE7 * 8000n) / 10000n, 2)} ${currency}`} />
                  <KV k={`Tax reserve (20%)`} v={`${fromE7((totalE7 * 2000n) / 10000n, 2)} ${currency}`} />
                  <KV k={`Rate (${pay} per ${currency})`} v={fromE7(quote.fx_rate_e7, 7)} />
                </div>
              </>
            ) : (
              <p className="text-[13px] text-ink-faint">{rows.length ? "Fetching live quote..." : "Add contractors to see the obligation."}</p>
            )}
          </div>
        </Card>

        {results.length > 0 && (
          <Card>
            <CardHeader
              title="Created payroll invoices"
              subtitle="Send each contractor's client its Pay Link"
              right={
                <Button
                  variant="secondary"
                  testId="download-batch-csv"
                  onClick={() => download(`paidmark-payroll-batch-${new Date().toISOString().slice(0, 10)}.csv`, "text/csv", batchCsv(results))}
                >
                  Download Batch CSV
                </Button>
              }
            />
            <ul className="divide-y divide-line" data-testid="batch-results">
              {results.map((r) => (
                <li key={r.invoiceId} className="space-y-2 px-5 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[13px] font-semibold">
                      #{r.invoiceId} {r.contractor}
                    </span>
                    <span className="num text-[12px] text-ink-soft">
                      {r.amount} {r.currency} = {fromE7(r.quotedStroops, 4)} {r.paySymbol}
                    </span>
                  </div>
                  <p className="mono text-[11px] break-anywhere">{r.muxedAddress}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <PayLinkButtons invoiceId={r.invoiceId} link={r.payLink} />
                    <TxLink hash={r.txHash} />
                  </div>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </div>
    </div>
  );
}
