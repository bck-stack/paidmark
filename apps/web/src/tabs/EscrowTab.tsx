import { useCallback, useEffect, useState } from "react";
import { fromE7, hexToBytes, receiptToCsv, receiptToJson, sigDataToJson } from "@waybill/sdk/browser";
import { INVOICE_READ_CONCURRENCY, api, mapLimit, type AppState, type InvoiceDetail, type TxInfo } from "../api";
import { PrintableReceipt } from "../components/PrintableReceipt";
import { AddressLink, Badge, Button, Card, CardHeader, ErrorNote, KV, PayLinkButtons, RecoveryDownload, ShareReceiptButtons, StatusPill, TxLink } from "../components/ui";
import { useMode } from "../mode";
import { TaxSummaryCard } from "../components/TaxSummaryCard";
import { cpu, currencyLabel, pct, usd } from "../format";
import { RECEIPT_STATUSES, bookkeepingCsvFor, download, payLink, receiptLink, releaseTxs, toReceipt } from "../receipts";
import { signChallenge, type WalletRecord } from "../wallet";

const SPLIT_COLORS = ["#047857", "#1D4ED8", "#B45309", "#6B7280", "#111827"];

/**
 * Invoices created by the smoke test and browser QA runs: references that
 * start with "Smoke" (any case) or "QA" ("QA ...", "QA-12", "qa run").
 */
export const isAutomatedRun = (reference: string): boolean => {
  const r = reference.trim();
  return /^smoke/i.test(r) || /^QA/.test(r) || /^qa\b/i.test(r);
};

type ListedInvoice = AppState["invoices"][number];

/**
 * Showcase order: the deployment's recorded invoices first (open
 * passkey-funded, then completed, then the rest), then other real invoices
 * newest first. Automated test runs are listed separately.
 */
export function orderInvoices(invoices: ListedInvoice[], showcaseIds: number[]): { real: ListedInvoice[]; automated: ListedInvoice[] } {
  const showcase = new Set(showcaseIds.map(String));
  const rank = (i: ListedInvoice): number =>
    (i.status === "Funded" || i.status === "PartiallyReleased") && i.funding_method === "MuxedDeposit" ? 0 : i.status === "Completed" ? 1 : 2;
  const featured = invoices.filter((i) => showcase.has(i.id)).sort((a, b) => rank(a) - rank(b) || Number(a.id) - Number(b.id));
  const others = invoices.filter((i) => !showcase.has(i.id) && !isAutomatedRun(i.reference)).sort((a, b) => Number(b.id) - Number(a.id));
  const automated = invoices.filter((i) => !showcase.has(i.id) && isAutomatedRun(i.reference)).sort((a, b) => Number(b.id) - Number(a.id));
  return { real: [...featured, ...others], automated };
}

export function EscrowTab({
  state,
  wallet,
  selected,
  onSelect,
  onChanged,
}: {
  state: AppState | null;
  wallet: WalletRecord | null;
  selected: number | null;
  onSelect: (id: number) => void;
  onChanged: () => void;
}) {
  const { copy, mode } = useMode();
  const plain = mode === "plain";
  const invoices = state?.invoices ?? [];
  const { real, automated } = orderInvoices(invoices, (state?.deployment.invoices ?? []).map((i) => i.invoiceId));
  const [showAutomated, setShowAutomated] = useState(false);
  const firstReal = real[0] ?? invoices[0];
  const current = selected ?? (firstReal ? Number(firstReal.id) : null);
  const listed = [...real, ...automated.filter((i) => showAutomated || String(current) === i.id)];
  const [detail, setDetail] = useState<InvoiceDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [lastTx, setLastTx] = useState<(TxInfo & { what: string }) | null>(null);
  const [txByMilestone, setTxByMilestone] = useState<Record<string, Record<number, string>>>({});
  const [refundNote, setRefundNote] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelled, setCancelled] = useState<{ txHash: string; refundedStroops: string; payer: string | null } | null>(null);

  const load = useCallback(async (id: number) => {
    try {
      setDetail(await api.invoice(id));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    setDetail(null);
    setLastTx(null);
    setRefundNote(null);
    setConfirmCancel(false);
    setCancelled(null);
    if (current !== null) void load(current);
  }, [current, load]);

  // Pin the default (first featured real invoice, #1003 on the demo deployment)
  // as the selection, so later state polls never move it to another invoice.
  const defaultId = firstReal ? Number(firstReal.id) : null;
  useEffect(() => {
    if (selected === null && defaultId !== null) onSelect(defaultId);
  }, [selected, defaultId, onSelect]);

  useEffect(() => {
    if (!state) return;
    const map: Record<string, Record<number, string>> = {};
    for (const p of state.deployment.proofs) {
      const rec = p.receipt as { milestone_index?: number } | undefined;
      if (p.invoiceId && rec && typeof rec.milestone_index === "number") {
        map[String(p.invoiceId)] = { ...(map[String(p.invoiceId)] ?? {}), [rec.milestone_index]: p.txHash };
      }
    }
    setTxByMilestone((prev) => ({ ...map, ...prev }));
  }, [state]);

  const inv = detail?.invoice;
  const demoAccount = state?.demoPayer.account ?? state?.deployment.accounts.demoPayerPasskeyAccount ?? null;
  const externalAccount = state?.externalWallet?.account ?? null;
  const signerKind: "wallet" | "demo" | null = !inv?.payer
    ? null
    : wallet && inv.payer === wallet.meta.accountAddress
      ? "wallet"
      : inv.payer === demoAccount || inv.payer === externalAccount
        ? "demo"
        : null;

  const release = async (idx: number) => {
    if (!inv) return;
    setBusy(`release-${idx}`);
    setError(null);
    try {
      let tx: TxInfo;
      if (signerKind === "wallet" && wallet) {
        const prep = await api.releasePrepare(Number(inv.id), idx);
        const sig = await signChallenge(wallet, hexToBytes(prep.challengeHex32));
        tx = (await api.releaseSubmit(Number(inv.id), { requestId: prep.requestId, ...sigDataToJson(sig) })).tx;
      } else {
        tx = (await api.releaseDemo(Number(inv.id), idx)).tx;
      }
      setLastTx({ ...tx, what: `Milestone ${idx} released` });
      setTxByMilestone((m) => ({ ...m, [inv.id]: { ...(m[inv.id] ?? {}), [idx]: tx.txHash } }));
      await load(Number(inv.id));
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const simulateRefund = async () => {
    if (!inv) return;
    setBusy("refund");
    try {
      const r = await api.refund(Number(inv.id), false);
      setRefundNote(r.simulated.result);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  // cancel_invoice needs the creator's signature; the API can only sign for
  // invoices it created (its relayer channel is their creator).
  const cancellable =
    !!inv && !!state?.apiCreator && inv.creator === state.apiCreator && (inv.status === "Draft" || inv.status === "Funded" || inv.status === "PartiallyReleased");

  const cancelInvoice = async () => {
    if (!inv) return;
    setBusy("cancel");
    setError(null);
    try {
      const r = await api.cancel(Number(inv.id));
      setCancelled({ txHash: r.txHash, refundedStroops: r.refundedStroops, payer: r.payer });
      setConfirmCancel(false);
      await load(Number(inv.id));
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const escrowId = state?.deployment.contracts.escrow.contractId ?? "";
  const names: Record<string, string> = state
    ? {
        [state.deployment.accounts.contractorPasskeyAccount]: "Contractor",
        [state.deployment.accounts.taxVault]: "Tax Vault",
        [state.deployment.accounts.studioOps]: "Studio Ops",
        ...(wallet ? { [wallet.meta.accountAddress]: "My passkey" } : {}),
      }
    : {};
  const milestoneTxs = detail && inv ? releaseTxs(detail, txByMilestone[inv.id] ?? {}) : {};
  const receipt = detail && inv ? toReceipt(detail, escrowId, milestoneTxs) : null;

  const exportBookkeeping = async () => {
    setBusy("bookkeeping");
    setError(null);
    try {
      const funded = invoices.filter((i) => BigInt(i.funded_amount) > 0n);
      const details = await mapLimit(funded, INVOICE_READ_CONCURRENCY, (i) => api.invoice(Number(i.id)));
      download(`waybill-bookkeeping-${new Date().toISOString().slice(0, 10)}.csv`, "text/csv", bookkeepingCsvFor(details, txByMilestone));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="grid gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
      <div className="min-w-0 lg:col-span-2">
        <TaxSummaryCard state={state} />
      </div>
      <Card>
        <CardHeader title={copy.invoicesTitle} subtitle={`${state?.stats.total_invoices ?? 0} on-chain, showcase invoices first`} />
        <div className="space-y-2 border-b border-line px-4 py-3">
          <Button variant="secondary" className="w-full" onClick={exportBookkeeping} busy={busy === "bookkeeping"} disabled={invoices.length === 0} testId="export-bookkeeping">
            Export Bookkeeping CSV
          </Button>
          {automated.length > 0 && (
            <button
              type="button"
              role="switch"
              aria-checked={showAutomated}
              onClick={() => setShowAutomated((v) => !v)}
              data-testid="toggle-automated"
              className={`flex w-full items-center justify-between gap-2 rounded-full border px-3 py-1.5 text-[12px] font-semibold transition ${
                showAutomated ? "border-cobalt/30 bg-cobalt-wash text-cobalt" : "border-line bg-paper text-ink-faint hover:text-ink"
              }`}
            >
              <span>Show automated test runs ({automated.length})</span>
              <span className={`relative h-4 w-7 shrink-0 rounded-full transition ${showAutomated ? "bg-cobalt" : "bg-line"}`} aria-hidden>
                <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white shadow-sm transition-all ${showAutomated ? "left-3.5" : "left-0.5"}`} />
              </span>
            </button>
          )}
        </div>
        <ul className="max-h-[620px] overflow-y-auto" data-testid="invoice-list">
          {listed.map((i) => (
            <li key={i.id}>
              <button
                type="button"
                onClick={() => onSelect(Number(i.id))}
                className={`flex w-full items-center justify-between gap-3 border-b border-line px-4 py-3 text-left hover:bg-paper ${
                  String(current) === i.id ? "bg-paper" : ""
                }`}
              >
                <span className="min-w-0">
                  <span className="block text-[13px] font-semibold">#{i.id}</span>
                  <span className="block truncate text-[12px] text-ink-faint">{i.reference}</span>
                </span>
                <span className="flex shrink-0 flex-col items-end gap-1">
                  <StatusPill status={i.status} />
                  <span className="num text-[11px] text-ink-faint">
                    {fromE7(i.invoice_amount_e7, 2)} {currencyLabel(i.invoice_currency)}
                  </span>
                </span>
              </button>
            </li>
          ))}
          {invoices.length === 0 && <li className="px-4 py-6 text-[13px] text-ink-faint">Loading invoices from Testnet...</li>}
        </ul>
      </Card>

      <div className="min-w-0 space-y-6">
        {!inv && (
          <Card className="p-6 text-[13px] text-ink-faint">
            <p data-testid="invoice-detail-loading">
              {error ??
                (current !== null
                  ? `Loading invoice #${current} from Stellar Testnet...`
                  : state
                    ? "No invoices on-chain yet. Create one in tab 2."
                    : "Loading invoices from Stellar Testnet...")}
            </p>
          </Card>
        )}
        {inv && (
          <Card>
            <CardHeader
              title={`Invoice #${inv.id}: ${inv.reference}`}
              subtitle={
                <span className="num">
                  {fromE7(inv.invoice_amount_e7, 2)} {currencyLabel(inv.invoice_currency)} settled in {inv.pay_symbol} · slippage guard{" "}
                  {inv.max_slippage_bps} bps
                </span>
              }
              right={<StatusPill status={inv.status} />}
            />
            <div className="grid gap-6 p-5 xl:grid-cols-2">
              <div className="min-w-0">
                <KV k="Deposit address" v={<span className="mono text-[11px] break-anywhere">{inv.muxedAddress}</span>} />
                <KV k="Payer" v={inv.payer ? <AddressLink address={inv.payer} /> : "binds on first deposit"} />
                <KV k="Funding" v={inv.funding_method === "None" ? "not funded" : inv.funding_method === "DirectReconcile" ? "direct SAC transfer, reconciled" : "deposit_for_invoice to W..."} />
                <KV k="Funded" v={`${fromE7(inv.funded_amount, 7)} ${inv.pay_symbol}`} />
                <KV k="Locked FX rate" v={inv.locked_fx_rate_e7 !== "0" ? `${fromE7(inv.locked_fx_rate_e7, 7)} ${inv.pay_symbol} per ${currencyLabel(inv.invoice_currency)}` : "n/a"} />
                <KV k="Locked value" v={inv.locked_pay_usd_e7 !== "0" ? usd(inv.locked_pay_usd_e7, 2) : "n/a"} />
                <KV k="Released" v={`${fromE7(inv.released_amount, 7)} ${inv.pay_symbol}`} />
                <KV k="Expiry" v={new Date(Number(inv.expiry_ts) * 1000).toISOString().slice(0, 10)} />
              </div>
              <div className="min-w-0">
                <p className="mb-2 text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Split waterfall</p>
                <div className="flex h-3 overflow-hidden rounded-full border border-line">
                  {inv.splits.map((s, i) => (
                    <div key={s.recipient} style={{ width: `${s.bps / 100}%`, background: SPLIT_COLORS[i % SPLIT_COLORS.length] }} />
                  ))}
                </div>
                <ul className="mt-2 space-y-1">
                  {inv.splits.map((s, i) => (
                    <li key={s.recipient} className="flex items-center justify-between gap-2 text-[12px]">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: SPLIT_COLORS[i % SPLIT_COLORS.length] }} />
                        {names[s.recipient] && <span className="font-medium">{names[s.recipient]}</span>}
                        <AddressLink address={s.recipient} />
                      </span>
                      <span className="num font-semibold">{pct(s.bps)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>

            <div className="border-t border-line p-5">
              <p className="mb-3 text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Milestones</p>
              <ol className="space-y-2" data-testid="milestones">
                {inv.milestones.map((m, idx) => {
                  const released = inv.released[idx];
                  const r = detail?.receipts.find((x) => x.milestone_index === idx);
                  const canRelease = !released && (inv.status === "Funded" || inv.status === "PartiallyReleased");
                  return (
                    <li key={idx} className="flex flex-wrap items-center gap-3 rounded-lg border border-line px-4 py-3">
                      <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[12px] font-bold ${released ? "bg-forest text-white" : "bg-paper text-ink-faint"}`}>
                        {idx + 1}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-[13px] font-semibold">
                          {m.label} <span className="num font-normal text-ink-faint">({pct(m.bps)})</span>
                        </span>
                        {r && (
                          <span className="num block text-[12px] text-ink-faint">
                            Paid {fromE7(r.payout_amount, 7)} {inv.pay_symbol} at ledger {r.released_ledger}
                            {milestoneTxs[idx] && (
                              <>
                                {" "}
                                · <TxLink hash={milestoneTxs[idx]!} />
                              </>
                            )}
                          </span>
                        )}
                      </span>
                      {released ? (
                        <Badge tone="forest">Released</Badge>
                      ) : canRelease ? (
                        <Button variant="cobalt" onClick={() => release(idx)} busy={busy === `release-${idx}`} disabled={signerKind === null || busy !== null} testId={`release-${idx}`}>
                          Approve & Release with Passkey (Gasless Fee-Bump)
                        </Button>
                      ) : (
                        <Badge tone="ochre">Awaiting funding</Badge>
                      )}
                    </li>
                  );
                })}
              </ol>
              {inv.status !== "Completed" && inv.status !== "Refunded" && inv.payer && signerKind === null && (
                <p className="mt-2 text-[12px] text-ochre">The payer passkey for this invoice is not in this browser, so release is disabled.</p>
              )}
              {signerKind === "demo" && inv.status !== "Completed" && (
                <p className="mt-2 text-[12px] text-ink-faint">Payer is the demo payer passkey account; the API signs its WebAuthn assertion with the server-held Testnet key.</p>
              )}
              {lastTx && (
                <div className="mt-3 rounded-lg border border-forest/25 bg-forest-wash p-3 text-[13px]" data-testid="release-result">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="forest">{lastTx.what}</Badge>
                    <TxLink hash={lastTx.txHash} />
                  </div>
                  <div className="mt-2 divide-y divide-forest/15">
                    <KV k="Passkey __check_auth CPU (approx.)" v={cpu(lastTx.checkAuthCpuInstructions)} />
                    <KV k="Total CPU" v={cpu(lastTx.cpuInstructions)} />
                    <KV k="Fee paid by passkey" v={<span className="font-semibold text-forest">0 XLM</span>} />
                    <KV k="FeeBumpTransaction fee source" v={<AddressLink address={lastTx.feeSource} />} />
                  </div>
                </div>
              )}
              <ErrorNote error={error} />
            </div>

            <div className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-4">
              <Button variant="secondary" disabled={!receipt} onClick={() => receipt && download(`waybill-invoice-${inv.id}.json`, "application/json", receiptToJson(receipt))}>
                Download Receipt JSON
              </Button>
              <Button variant="secondary" disabled={!receipt} onClick={() => receipt && download(`waybill-invoice-${inv.id}.csv`, "text/csv", receiptToCsv(receipt))}>
                Download CSV
              </Button>
              <Button variant="secondary" onClick={() => window.print()} testId="print-receipt">
                Print Receipt
              </Button>
              <PayLinkButtons invoiceId={inv.id} link={payLink(inv.id)} />
              {RECEIPT_STATUSES.has(inv.status) && <ShareReceiptButtons invoiceId={inv.id} link={receiptLink(inv.id)} />}
              <RecoveryDownload />
              <Button variant="ghost" onClick={simulateRefund} busy={busy === "refund"}>
                Simulate expiry refund
              </Button>
              {refundNote && <span className="text-[12px] text-ink-soft">{refundNote}</span>}
            </div>
            {(cancellable || cancelled) && (
              <div className="border-t border-line px-5 py-4" data-testid="cancel-invoice">
                {cancelled ? (
                  <div className="rounded-lg border border-brick/25 bg-brick-wash p-3 text-[13px]" data-testid="cancel-result">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="brick">{plain ? "CANCELLED" : "cancel_invoice: Refunded"}</Badge>
                      <TxLink hash={cancelled.txHash} />
                    </div>
                    <p className="num mt-2 text-[12px] text-ink-soft">
                      {fromE7(cancelled.refundedStroops, 7)} {inv.pay_symbol} {plain ? "returned to the payer" : "refunded to the bound payer"}
                      {cancelled.payer ? (
                        <>
                          {" "}
                          <AddressLink address={cancelled.payer} />
                        </>
                      ) : (
                        " (nothing was funded)"
                      )}
                    </p>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    {confirmCancel ? (
                      <>
                        <span className="text-[12px] text-brick">
                          {plain
                            ? "Cancel this invoice? Money not yet paid out goes back to the payer. This cannot be undone."
                            : "Calls waybill-escrow.cancel_invoice: unreleased escrow is refunded to the payer and the invoice becomes Refunded. Irreversible."}
                        </span>
                        <Button variant="primary" onClick={cancelInvoice} busy={busy === "cancel"} disabled={busy !== null} testId="cancel-confirm">
                          Yes, cancel invoice
                        </Button>
                        <Button variant="ghost" onClick={() => setConfirmCancel(false)} disabled={busy !== null}>
                          Keep it
                        </Button>
                      </>
                    ) : (
                      <Button variant="secondary" onClick={() => setConfirmCancel(true)} disabled={busy !== null} testId="cancel-invoice-button">
                        {inv.status === "Draft" ? "Cancel draft invoice" : "Cancel unreleased invoice"}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
          </Card>
        )}
      </div>

      {inv && receipt && <PrintableReceipt receipt={receipt} names={names} />}
    </div>
  );
}
