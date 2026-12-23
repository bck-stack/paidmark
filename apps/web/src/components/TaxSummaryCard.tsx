import { useEffect, useMemo, useState } from "react";
import { fromE7, taxSplitSummary, taxSummaryCsv, type AssetTaxTotals, type RoleTotals } from "@paidmark/sdk/browser";
import { INVOICE_READ_CONCURRENCY, api, mapLimit, type AppState, type InvoiceDetail } from "../api";
import { usd } from "../format";
import { download } from "../receipts";
import { Badge, Button, Card, CardHeader, ErrorNote } from "./ui";

type Pick = (a: AssetTaxTotals) => bigint;

function Tile({ label, assets, pick, usdE7, testId, tone = "ink" }: { label: string; assets: AssetTaxTotals[]; pick: Pick; usdE7?: bigint; testId: string; tone?: "ink" | "forest" | "cobalt" | "ochre" }) {
  const color = { ink: "text-ink", forest: "text-forest", cobalt: "text-cobalt", ochre: "text-ochre" }[tone];
  return (
    <div className="min-w-0 rounded-lg border border-line px-4 py-3" data-testid={testId}>
      <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">{label}</p>
      {assets.length === 0 && <p className="num mt-1 text-[18px] font-bold text-ink-faint">0</p>}
      {assets.map((a) => (
        <p key={a.asset} className={`num mt-1 text-[18px] leading-tight font-bold ${color}`}>
          {fromE7(pick(a), 4)} <span className="text-[12px] font-semibold">{a.asset}</span>
          <span className="block text-[11px] font-normal text-ink-faint">{pick(a).toString()} stroops</span>
        </p>
      ))}
      {usdE7 !== undefined && <p className="num mt-1 text-[12px] text-ink-soft">{usd(usdE7.toString(), 2)} at locked FX</p>}
    </div>
  );
}

/**
 * Live totals across every funded invoice on the escrow, from on-chain
 * invoice state and milestone receipts: billed, settled, routed per role,
 * still held, refunded, and the 0-stroops-stranded invariant.
 */
export function TaxSummaryCard({ state }: { state: AppState | null }) {
  const [details, setDetails] = useState<InvoiceDetail[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const funded = useMemo(() => (state?.invoices ?? []).filter((i) => BigInt(i.funded_amount || "0") > 0n), [state]);
  // Refetch receipts only when a funded invoice changes, not on every state poll.
  const key = funded.map((i) => `${i.id}:${i.status}:${i.released_amount}:${i.refunded_amount}`).join(",");

  useEffect(() => {
    if (!state) return;
    let live = true;
    mapLimit(funded, INVOICE_READ_CONCURRENCY, (i) => api.invoice(Number(i.id)))
      .then((d) => {
        if (!live) return;
        setDetails(d);
        setError(null);
      })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [key, !!state]);

  const roles = state
    ? {
        taxVaults: [state.deployment.accounts.taxVault, ...(state.deployment.accounts.usdcTaxVault ? [state.deployment.accounts.usdcTaxVault] : [])],
        studioOps: [state.deployment.accounts.studioOps, ...(state.deployment.accounts.usdcStudioOps ? [state.deployment.accounts.usdcStudioOps] : [])],
      }
    : null;
  const summary = details && roles ? taxSplitSummary(details.map((d) => ({ invoice: d.invoice, receipts: d.receipts })), roles) : null;
  const routedTotal = (r: RoleTotals) => r.contractor + r.tax + r.studio;

  return (
    <Card>
      <CardHeader
        title="Tax & Split Summary"
        subtitle={
          summary
            ? `${summary.invoices} funded invoice${summary.invoices === 1 ? "" : "s"} on paidmark-escrow, totals from on-chain receipts`
            : "Reading funded invoices and milestone receipts from Testnet..."
        }
        right={
          <div className="flex flex-wrap items-center gap-2">
            {summary && (
              <span data-testid="stranded-badge">
                <Badge tone={summary.invariantHolds ? "forest" : "brick"}>
                  {summary.invariantHolds ? "0 stroops stranded" : `${summary.strandedStroops} stroops stranded`}
                </Badge>
              </span>
            )}
            <Button
              variant="secondary"
              disabled={!summary}
              testId="export-tax-summary"
              onClick={() => summary && download(`paidmark-tax-split-summary-${new Date().toISOString().slice(0, 10)}.csv`, "text/csv", taxSummaryCsv(summary))}
            >
              Export Tax & Split Summary CSV
            </Button>
          </div>
        }
      />
      <div className="p-5" data-testid="tax-summary">
        {summary ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              <div className="min-w-0 rounded-lg border border-line px-4 py-3" data-testid="tax-billed">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Total Billed (USD equivalent)</p>
                <p className="num mt-1 text-[22px] leading-tight font-bold">{usd(summary.billedUsdE7.toString(), 2)}</p>
                <p className="text-[11px] text-ink-faint">USD value locked by Reflector at funding time</p>
              </div>
              <Tile label="Total Settled" assets={summary.assets} pick={(a) => a.settledStroops} testId="tax-settled" />
              <Tile label="Routed to Contractor Accounts" assets={summary.assets} pick={(a) => a.routed.contractor} usdE7={summary.routedUsdE7.contractor} testId="tax-contractor" tone="forest" />
              <Tile label="Reserved in Tax Vaults" assets={summary.assets} pick={(a) => a.routed.tax} usdE7={summary.routedUsdE7.tax} testId="tax-vault" tone="cobalt" />
              <Tile label="Studio / Ops Share" assets={summary.assets} pick={(a) => a.routed.studio} usdE7={summary.routedUsdE7.studio} testId="tax-studio" tone="ochre" />
              <Tile label="Held in Escrow (unreleased)" assets={summary.assets} pick={(a) => a.heldStroops} testId="tax-held" />
            </div>
            <div className="mt-3 space-y-1" data-testid="tax-invariant">
              {summary.assets.map((a) => (
                <p key={a.asset} className="num text-[12px] text-ink-soft break-anywhere">
                  {a.asset}: settled {a.settledStroops.toString()} = routed {routedTotal(a.routed).toString()} + held {a.heldStroops.toString()} + refunded{" "}
                  {a.refundedStroops.toString()} stroops, stranded {a.strandedStroops.toString()}
                </p>
              ))}
              <p className="text-[11px] text-ink-faint">
                Each release splits atomically on-chain; the last recipient takes the rounding remainder and the last milestone takes the exact balance, so nothing is left
                behind.
              </p>
            </div>
          </>
        ) : (
          !error && <p className="text-[13px] text-ink-faint">Loading...</p>
        )}
        <ErrorNote error={error} />
      </div>
    </Card>
  );
}
