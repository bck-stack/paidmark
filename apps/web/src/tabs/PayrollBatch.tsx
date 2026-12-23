import { useEffect, useMemo, useState } from "react";
import { batchCsv, fromE7, plainE7, toE7, type BatchInvoiceRow, type FxQuoteJson } from "@waybill/sdk/browser";
import { api, type AppState } from "../api";
import { splitVaults } from "../accounts";
import { AddressLink, Badge, Button, Card, CardHeader, CopyButton, ErrorNote, KV, PayLinkButtons, Segmented, TxLink, inputBase } from "../components/ui";
import { usd } from "../format";
import { download, payLink } from "../receipts";

interface PayrollRow {
  name: string;
  recipient: string;
  amount: string;
}

const CONTRACTOR_BPS = 8000;
const TAX_RESERVE_BPS = 2000;
const MAX_ROWS = 10;
const AMOUNT_RE = /^\d{1,9}(\.\d{1,7})?$/;
const ADDRESS_RE = /^[GC][A-Z2-7]{55}$/;

function rowError(r: PayrollRow, taxVault: string): string | null {
  if (!r.name.trim()) return "name required";
  if (!AMOUNT_RE.test(r.amount) || Number(r.amount) <= 0) return "positive amount required";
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
  const [pay, setPay] = useState<"XLM" | "USDC">("XLM");
  const [quote, setQuote] = useState<(FxQuoteJson & { cpuInstructions: number }) | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [results, setResults] = useState<BatchInvoiceRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const accounts = state?.deployment.accounts;
  // USDC payouts to classic accounts need a USDC trustline: use the USDC-capable tax vault.
  const taxVault = accounts ? splitVaults(accounts, pay).taxVault : "";

  const loadPreset = () => {
    if (!accounts) return;
    // Testnet preset: payout addresses are existing demo accounts so releases
    // succeed; replace them with each contractor's own address.
    setCurrency("EUR");
    setPay("XLM");
    setRows([
      { name: "Elena K. - Berlin", recipient: accounts.contractorPasskeyAccount, amount: "10" },
      { name: "Kenji T. - Tokyo", recipient: accounts.externalPayer, amount: "8" },
      { name: "Maya R. - Toronto", recipient: accounts.studioOps, amount: "6" },
    ]);
    setResults([]);
    setProgress(null);
    setError(null);
  };

  const errors = rows.map((r) => rowError(r, taxVault));
  const valid = rows.length > 0 && errors.every((e) => e === null);
  const totalE7 = useMemo(
    () => rows.reduce((a, r) => (AMOUNT_RE.test(r.amount) ? a + toE7(r.amount) : a), 0n),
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

  const update = (i: number, patch: Partial<PayrollRow>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  const createBatch = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    setResults([]);
    setProgress({ done: 0, total: rows.length });
    const created: BatchInvoiceRow[] = [];
    try {
      for (const [i, r] of rows.entries()) {
        const c = await api.createInvoice({
          reference: `Payroll: ${r.name}`.slice(0, 64),
          currency,
          amount: r.amount,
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
        created.push({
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
        });
        setResults([...created]);
        setProgress({ done: i + 1, total: rows.length });
      }
      onCreated();
    } catch (e) {
      setError(`stopped after ${created.length}/${rows.length}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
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
            <Segmented value={currency} onChange={setCurrency} options={[{ value: "EUR", label: "EUR" }, { value: "USD", label: "USD" }]} />
            <Segmented value={pay} onChange={setPay} options={[{ value: "XLM", label: "XLM" }, { value: "USDC", label: "USDC" }]} />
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
              {rows.map((r, i) => (
                <div key={i}>
                  <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_96px_28px] gap-2">
                    <input className={`${inputBase} min-w-0`} value={r.name} maxLength={48} onChange={(e) => update(i, { name: e.target.value })} />
                    <input
                      className={`${inputBase} mono min-w-0 text-[12px]`}
                      value={r.recipient}
                      spellCheck={false}
                      onChange={(e) => update(i, { recipient: e.target.value.trim() })}
                    />
                    <input
                      className={`${inputBase} min-w-0 text-right`}
                      value={r.amount}
                      inputMode="decimal"
                      onChange={(e) => update(i, { amount: e.target.value.trim() })}
                    />
                    <button
                      type="button"
                      aria-label={`Remove ${r.name}`}
                      className="rounded-md text-[16px] text-ink-faint hover:text-brick"
                      onClick={() => setRows(rows.filter((_, j) => j !== i))}
                    >
                      x
                    </button>
                  </div>
                  {errors[i] && <p className="mt-0.5 text-[11px] text-brick">{errors[i]}</p>}
                </div>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              variant="ghost"
              disabled={rows.length >= MAX_ROWS || busy}
              onClick={() => setRows([...rows, { name: `Contractor ${rows.length + 1}`, recipient: accounts?.contractorPasskeyAccount ?? "", amount: "5" }])}
            >
              Add contractor
            </Button>
            <span className="text-[12px] text-ink-faint">
              Tax reserve (20%): {taxVault ? <AddressLink address={taxVault} /> : "loading"}
            </span>
          </div>

          <ErrorNote error={error} />
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={createBatch} busy={busy} disabled={!valid || busy} testId="create-batch">
              Create Batch Invoices on Testnet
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
          <CardHeader title="Total Payroll Summary" subtitle="Live Reflector obligation across all rows" />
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
                  onClick={() => download(`waybill-payroll-batch-${new Date().toISOString().slice(0, 10)}.csv`, "text/csv", batchCsv(results))}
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
                    <CopyButton text={r.muxedAddress} label="Copy W..." />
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
