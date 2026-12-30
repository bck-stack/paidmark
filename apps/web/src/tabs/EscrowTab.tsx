import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fromE7, hexToBytes, quotedDue, receiptToCsv, receiptToJson, sigDataToJson, slippageBps, splitAmount } from "@paidmark/sdk/browser";
import { api, getCancelCode, saveCancelCode, type AppState, type CancelResult, type DeliveryHashes, type InvoiceDetail, type RequoteResult, type TxInfo } from "../api";
import { accountNames, sellerIdentity } from "../accounts";
import { PrintableReceipt } from "../components/PrintableReceipt";
import { AddressLink, Badge, Button, Card, CardHeader, ErrorNote, KV, PayLinkButtons, RecoveryDownload, ShareReceiptButtons, StatusPill, TxLink, inputBase, short } from "../components/ui";
import { useAmount, useMode } from "../mode";
import { HeldShares } from "../components/HeldShares";
import { TaxSummaryCard } from "../components/TaxSummaryCard";
import { EmbedSnippet } from "../components/Rails";
import { DeliverPanel } from "../components/DeliverPanel";
import { SplitTalk } from "../components/SplitTalk";
import { cpu, currencyLabel, dayTime, fundingLabel, pct, usd } from "../format";
import { RECEIPT_STATUSES, bookkeepingCsvFor, download, payLink, receiptLink, releaseTxs, toReceipt } from "../receipts";
import { awarded, newConfirmation, releaseAsDemo, splitAward } from "../opening";
import { issuedHere } from "../ownInvoices";
import { makeSeal } from "../sealedOffers";
import { ownKeyDescription, releaseLabel, releaseSignerOf, signPrepared } from "../signer";
import { signChallenge, type WalletRecord } from "../wallet";

const SPLIT_COLORS = ["#047857", "#1D4ED8", "#B45309", "#6B7280", "#111827"];

/**
 * Invoices created by `paidmark try`, the smoke test, load probes and browser
 * QA runs: references that start with "Try it:", with "Smoke" or "Probe" (any
 * case) or "QA" ("QA ...", "QA-12", "qa run").
 */
export const isAutomatedRun = (reference: string): boolean => {
  const r = reference.trim();
  return /^(smoke|probe|try it:)/i.test(r) || /^QA/.test(r) || /^qa\b/i.test(r);
};

type ListedInvoice = AppState["invoices"][number];

/**
 * The visitor's own invoices first, newest on top. Then the showcase: the deployment's recorded invoices (open
 * passkey-funded, then completed, then the rest), then other real invoices
 * newest first. Automated test runs are listed separately.
 */
export function orderInvoices(invoices: ListedInvoice[], showcaseIds: number[], isOwn: (i: ListedInvoice) => boolean = () => false): { real: ListedInvoice[]; automated: ListedInvoice[] } {
  const showcase = new Set(showcaseIds.map(String));
  const rank = (i: ListedInvoice): number =>
    (i.status === "Funded" || i.status === "PartiallyReleased") && i.funding_method === "MuxedDeposit" ? 0 : i.status === "Completed" ? 1 : 2;
  const own = invoices.filter(isOwn).sort((a, b) => Number(b.id) - Number(a.id));
  invoices = invoices.filter((i) => !isOwn(i));
  const featured = invoices.filter((i) => showcase.has(i.id)).sort((a, b) => rank(a) - rank(b) || Number(a.id) - Number(b.id));
  const others = invoices.filter((i) => !showcase.has(i.id) && !isAutomatedRun(i.reference)).sort((a, b) => Number(b.id) - Number(a.id));
  const automated = invoices.filter((i) => !showcase.has(i.id) && isAutomatedRun(i.reference)).sort((a, b) => Number(b.id) - Number(a.id));
  return { real: [...own, ...featured, ...others], automated };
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
  const money = useAmount();
  const plain = mode === "plain";
  const escrowId = state?.deployment.contracts.escrow.contractId ?? "";
  const ownAccount = wallet?.meta.accountAddress;
  const issued = useMemo(() => issuedHere(escrowId), [escrowId, state]);
  const isOwn = (i: ListedInvoice): boolean => issued.includes(Number(i.id)) || (ownAccount !== undefined && (i.creator === ownAccount || i.splits[0]?.recipient === ownAccount));
  const [older, setOlder] = useState<ListedInvoice[]>([]);
  const recent = state?.invoices ?? [];
  const invoices = [...recent, ...older.filter((o) => !recent.some((i) => i.id === o.id))];
  // The state lists the newest invoices only: a studio's older ones are read one by one.
  const missing = state ? issued.filter((id) => !recent.some((i) => i.id === String(id))).join() : "";
  useEffect(() => {
    if (!missing) return;
    let on = true;
    void Promise.all(missing.split(",").map((id) => api.invoice(id).then((d) => d.invoice, () => null))).then((all) => on && setOlder(all.filter((i) => i !== null)));
    return () => void (on = false);
  }, [missing]);
  const { real, automated } = orderInvoices(invoices, (state?.deployment.invoices ?? []).map((i) => i.invoiceId), isOwn);
  const [showAutomated, setShowAutomated] = useState(false);
  const [showOthers, setShowOthers] = useState(false);
  const others = real.filter((i) => !isOwn(i));
  /** Whoever has invoices of their own sees those, and the rest of the Testnet on request. */
  const canHideOthers = plain && real.length > others.length && others.length > 0;
  const onlyOwn = canHideOthers && !showOthers;
  const [requoted, setRequoted] = useState<RequoteResult | null>(null);
  const firstReal = real[0] ?? invoices[0];
  const current = selected ?? (firstReal ? Number(firstReal.id) : null);
  const listed = [...real.filter((i) => !onlyOwn || isOwn(i) || String(current) === i.id), ...automated.filter((i) => showAutomated || String(current) === i.id)];
  const [detail, setDetail] = useState<InvoiceDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [lastTx, setLastTx] = useState<(TxInfo & { what: string }) | null>(null);
  const [txByMilestone, setTxByMilestone] = useState<Record<string, Record<number, string>>>({});
  const [refundNote, setRefundNote] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelled, setCancelled] = useState<{ txHash: string; refundedStroops: string; payer: string | null } | null>(null);
  const [pastedCode, setPastedCode] = useState("");
  // Bumped when a pasted cancel code is saved, so the cancel button appears.
  const [, setCodeTick] = useState(0);

  const reads = useRef(0);
  const load = useCallback(async (id: number) => {
    // Reads can overlap; only the newest one counts.
    const n = ++reads.current;
    try {
      const next = await api.invoice(id);
      if (n !== reads.current) return;
      setDetail(next);
      setError(null);
    } catch (e) {
      if (n === reads.current) setError(e instanceof Error ? e.message : String(e));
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

  // The other side may have paid, approved or objected meanwhile: the open invoice is read again with every new state.
  const openId = detail && detail.invoice.id === String(current) && !["Completed", "Refunded"].includes(detail.invoice.status) ? current : null;
  useEffect(() => {
    if (openId === null || busy || document.hidden) return;
    const n = ++reads.current;
    api.invoice(openId).then(
      (next) => n === reads.current && setDetail(next),
      () => undefined,
    );
    // Only a new state asks again.
  }, [state]);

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
  const signerKind = releaseSignerOf(inv?.payer ?? null, wallet, demoAccount, externalAccount);

  const release = async (idx: number) => {
    if (!inv) return;
    setBusy(`release-${idx}`);
    setError(null);
    const locked = !!detail?.milestoneReview?.[idx]?.key_hash;
    try {
      let tx: TxInfo;
      if (signerKind === "wallet" || signerKind === "stellar") {
        const prep = await api.releasePrepare(Number(inv.id), idx, locked ? await newConfirmation(Number(inv.id), idx) : undefined);
        tx = (await api.releaseSubmit(Number(inv.id), await signPrepared(prep, wallet))).tx;
      } else {
        tx = (await releaseAsDemo(Number(inv.id), idx)).tx;
      }
      setLastTx({ ...tx, what: `Milestone ${idx + 1} ${locked ? "approved" : "released"}` });
      if (!locked) setTxByMilestone((m) => ({ ...m, [inv.id]: { ...(m[inv.id] ?? {}), [idx]: tx.txHash } }));
      await load(Number(inv.id));
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  // Contractor protection: the lead contractor (first split recipient) marks
  // a milestone delivered, the payer may dispute for 7 days, then anyone can
  // claim it for the contractor. Refunds and cancels wait meanwhile.
  const isLeadContractor = !!wallet && !!inv && inv.splits[0]?.recipient === wallet.meta.accountAddress;
  const reviewAction = async (idx: number, action: "deliver" | "dispute" | "claim", delivery?: DeliveryHashes): Promise<boolean> => {
    if (!inv) return false;
    setBusy(`${action}-${idx}`);
    setError(null);
    // The claim of a locked file puts its key on the ledger first.
    let claimOpens = false;
    try {
      let tx: TxInfo;
      if (action === "claim") {
        const r = await api.claimMilestone(Number(inv.id), idx);
        tx = r.tx;
        if (r.receipt) setTxByMilestone((m) => ({ ...m, [inv.id]: { ...(m[inv.id] ?? {}), [idx]: tx.txHash } }));
        else claimOpens = true;
      } else {
        const prep = await api.milestonePrepare(Number(inv.id), idx, action, delivery);
        tx = (await api.milestoneSubmit(Number(inv.id), await signPrepared(prep, wallet))).tx;
      }
      const what = action === "deliver" ? `Milestone ${idx + 1} marked delivered` : action === "dispute" ? `Milestone ${idx + 1} disputed` : claimOpens ? `Milestone ${idx + 1} opened, it pays out in an hour` : `Milestone ${idx + 1} claimed after review`;
      setLastTx({ ...tx, what });
      await load(Number(inv.id));
      onChanged();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(null);
    }
  };
  /** Either side of a disagreement: which split it would accept, or the invoice's own split after the deadline. */
  const endDispute = async (idx: number, studioBps: number | null | "deadline", side: "studio" | "client" = "studio") => {
    if (!inv) return;
    const otherOffer = side === "studio" ? detail?.milestoneReview?.[idx]?.payer_offer : detail?.milestoneReview?.[idx]?.contractor_offer;
    const accepting = typeof studioBps === "number" && studioBps === (otherOffer ?? null);
    setBusy(studioBps === "deadline" ? "settle" : studioBps === null ? "drop-split" : accepting ? "accept-split" : "offer-split");
    setError(null);
    try {
      const id = Number(inv.id);
      const tx = studioBps === "deadline" ? (await api.settleDispute(id)).tx : (await api.milestoneSubmit(id, await signPrepared(await api.offerPrepare(id, idx, side, studioBps), wallet))).tx;
      if (accepting || studioBps === "deadline") setTxByMilestone((m) => ({ ...m, [inv.id]: { ...(m[inv.id] ?? {}), [idx]: tx.txHash } }));
      setLastTx({ ...tx, what: accepting || studioBps === "deadline" ? `Milestone ${idx + 1} settled` : studioBps === null ? "Offer taken back" : `Offer for milestone ${idx + 1} is on the ledger` });
      await load(id);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const seal = async (idx: number, studioBps: number | null, side: "studio" | "client" = "studio") => {
    if (!inv) return;
    setBusy(studioBps === null ? "drop-seal" : "seal-split");
    setError(null);
    try {
      const id = Number(inv.id);
      const made = studioBps === null ? null : await makeSeal(id, idx, side, studioBps);
      const { tx } = await api.milestoneSubmit(id, await signPrepared(await api.sealPrepare(id, idx, side, made?.seal ?? null), wallet));
      setLastTx({ ...tx, what: made ? `Sealed offer for milestone ${idx + 1} is on the ledger` : "Sealed offer taken back" });
      await load(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const nowSecs = Math.floor(Date.now() / 1000);
  const day = (secs: string) => new Date(Number(secs) * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";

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

  // cancel_invoice needs the creator's signature (`invoice.creator.require_auth()`).
  // Passkey-issued invoices: the creator's own passkey in this browser signs it.
  // Relayer-issued quick demos: the API signs for its relayer channel, and
  // only with the invoice's cancel code, which only the browser that created
  // the invoice holds (or someone who pastes it below).
  const isOpen = !!inv && (inv.status === "Draft" || inv.status === "Funded" || inv.status === "PartiallyReleased");
  const passkeyCancellable = isOpen && !!wallet && inv.creator === wallet.meta.accountAddress;
  const openForCancel = isOpen && !passkeyCancellable && !!state?.apiCreator && inv.creator === state.apiCreator;
  const cancelCode = inv && openForCancel ? getCancelCode(inv.id) : null;
  const cancellable = passkeyCancellable || (openForCancel && !!cancelCode);
  const seller = inv && state ? sellerIdentity(inv.creator, { apiCreator: state?.apiCreator, ownAccount: wallet?.meta.accountAddress }) : null;

  // requote_invoice has the same creator rule as cancel_invoice, for unpaid and unexpired invoices only.
  const requotable = cancellable && inv?.status === "Draft" && nowSecs <= Number(inv.expiry_ts);
  const quoteDrift =
    inv?.status === "Draft" && detail?.liveQuote ? slippageBps(quotedDue(inv), BigInt(detail.liveQuote.pay_amount_stroops)) : null;

  const requoteInvoice = async () => {
    if (!inv || !requotable) return;
    setBusy("requote");
    setError(null);
    try {
      let r: RequoteResult;
      if (passkeyCancellable && wallet) {
        const prep = await api.prepareRequote(Number(inv.id));
        const sig = await signChallenge(wallet, hexToBytes(prep.challengeHex32));
        r = await api.submitRequote(Number(inv.id), { prepareId: prep.prepareId, ...sigDataToJson(sig) });
      } else {
        r = await api.requote(Number(inv.id), cancelCode!);
      }
      setRequoted(r);
      await load(Number(inv.id));
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const applyPastedCode = () => {
    if (!inv) return;
    if (saveCancelCode(inv.id, pastedCode)) {
      setPastedCode("");
      setCodeTick((t) => t + 1);
      setError(null);
    } else {
      setError("A cancel code is 32 hex characters (0-9, a-f).");
    }
  };

  const cancelInvoice = async () => {
    if (!inv || (!passkeyCancellable && !cancelCode)) return;
    setBusy("cancel");
    setError(null);
    try {
      let r: CancelResult;
      if (passkeyCancellable && wallet) {
        const prep = await api.prepareCancel(Number(inv.id));
        const sig = await signChallenge(wallet, hexToBytes(prep.challengeHex32));
        r = await api.submitCancel(Number(inv.id), { prepareId: prep.prepareId, ...sigDataToJson(sig) });
      } else {
        r = await api.cancel(Number(inv.id), cancelCode!);
      }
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

  const names = accountNames(state, wallet?.meta.accountAddress);
  const showcase = (state?.deployment.invoices ?? []).filter((i) => i.expectedStatus === "Funded" && invoices.some((x) => x.id === String(i.invoiceId)));
  const milestoneTxs = detail && inv ? releaseTxs(detail, txByMilestone[inv.id] ?? {}) : {};
  const milestoneShares = inv ? splitAmount(BigInt(inv.funded_amount), inv.milestones.map((m) => m.bps)) : [];
  const receipt = detail && inv ? toReceipt(detail, escrowId, milestoneTxs) : null;

  const exportBookkeeping = async () => {
    setBusy("bookkeeping");
    setError(null);
    try {
      const details = await api.books();
      download(`paidmark-bookkeeping-${new Date().toISOString().slice(0, 10)}.csv`, "text/csv", bookkeepingCsvFor(details, txByMilestone));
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
      {showcase.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-xl border border-cobalt/25 bg-cobalt-wash px-4 py-3 lg:col-span-2" data-testid="showcase-picker">
          <span className="text-[12px] font-semibold text-cobalt">{plain ? "Live invoices you can approve now:" : "Funded showcase invoices (live release testing):"}</span>
          {showcase.map((s) => (
            <button
              key={s.invoiceId}
              type="button"
              onClick={() => onSelect(s.invoiceId)}
              data-testid={`showcase-${s.invoiceId}`}
              aria-current={current === s.invoiceId ? "true" : undefined}
              className={`min-w-0 rounded-full border px-3 py-1 text-[12px] font-semibold transition ${
                current === s.invoiceId ? "border-cobalt bg-white text-cobalt" : "border-cobalt/25 bg-white/70 text-ink-soft hover:text-ink"
              }`}
            >
              #{s.invoiceId} {s.reference}
              {s.reference.includes(s.payAsset ?? "XLM") ? "" : ` (${s.payAsset ?? "XLM"})`}
            </button>
          ))}
        </div>
      )}
      <Card>
        <CardHeader
          title={plain && !invoices.some(isOwn) ? "Invoices to look at" : copy.invoicesTitle}
          subtitle={onlyOwn ? `${real.length - others.length} of ${state?.stats.total_invoices ?? 0} on the test network` : `${state?.stats.total_invoices ?? 0} on-chain, ${invoices.some(isOwn) ? "yours" : "showcase invoices"} first`}
        />
        <div className="space-y-2 border-b border-line px-4 py-3">
          <Button variant="secondary" className="w-full" onClick={exportBookkeeping} busy={busy === "bookkeeping"} disabled={invoices.length === 0} testId="export-bookkeeping">
            Export Bookkeeping CSV
          </Button>
          {canHideOthers && (
            <Button variant="ghost" className="w-full" onClick={() => setShowOthers((v) => !v)} testId="toggle-others">
              {showOthers ? "Show only mine" : "Show everybody's test invoices"}
            </Button>
          )}
          {automated.length > 0 && !onlyOwn && (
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
                  <span className="block text-[13px] font-semibold">
                    #{i.id}
                    {isOwn(i) && <span className="text-[11px] text-cobalt"> Yours</span>}
                  </span>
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
                <KV k="Invoice address (CAP-84)" v={<span className="mono text-[11px] break-anywhere">{inv.muxedAddress}</span>} />
                {seller && (
                  <KV
                    k={plain ? "Issued by" : "On-chain creator"}
                    v={
                      <span className="inline-flex flex-wrap items-center justify-end gap-1.5" data-testid="invoice-seller">
                        <Badge tone={seller.kind === "relayer" ? "muted" : "cobalt"}>{seller.label}</Badge>
                        <AddressLink address={inv.creator} />
                      </span>
                    }
                  />
                )}
                <KV k="Payer" v={inv.payer ? <AddressLink address={inv.payer} /> : "binds on first deposit"} />
                <KV k="Funding" v={fundingLabel(inv.funding_method)} />
                <KV k="Funded" v={`${money(inv.funded_amount, 7)} ${inv.pay_symbol}`} />
                {BigInt(inv.discount_amount) > 0n && <KV k="Paid early, sent back" v={`${money(inv.discount_amount, 7)} ${inv.pay_symbol}`} />}
                {BigInt(inv.late_fee_e7) > 0n && <KV k="Late fee included" v={`${fromE7(inv.late_fee_e7, 2)} ${currencyLabel(inv.invoice_currency)}`} />}
                {inv.dates.early_until !== "0" && <KV k="Discount for paying early" v={`${pct(inv.dates.early_bps)} until ${dayTime(inv.dates.early_until)}`} />}
                {inv.dates.due_ts !== "0" && <KV k="Due" v={`${dayTime(inv.dates.due_ts)}${inv.dates.late_bps ? `, then ${pct(inv.dates.late_bps)} more` : ""}`} />}
                {inv.document && <KV k="Invoice file (SHA-256)" v={<span className="mono text-[11px] break-anywhere">{inv.document}</span>} />}
                <KV k="Locked FX rate" v={inv.locked_fx_rate_e7 !== "0" ? `${fromE7(inv.locked_fx_rate_e7, 7)} ${inv.pay_symbol} per ${currencyLabel(inv.invoice_currency)}` : "n/a"} />
                <KV k="Locked value" v={inv.locked_pay_usd_e7 !== "0" ? usd(inv.locked_pay_usd_e7, 2) : "n/a"} />
                <KV k="Released" v={`${money(inv.released_amount, 7)} ${inv.pay_symbol}`} />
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
                  const review = detail?.milestoneReview?.[idx];
                  // The contract takes one delivery at a time, so a client never has two clocks running.
                  const anotherInReview = detail?.milestoneReview?.some((x) => !x.released && x.delivered_at !== "0") ?? false;
                  const delivered = !!review && review.delivered_at !== "0" && !released;
                  const disputed = delivered && review.disputed;
                  const timeoutAt = Number(review?.dispute_timeout_at ?? 0);
                  const disputeTimedOut = disputed && nowSecs >= timeoutAt;
                  const disputedOn = day(review?.disputed_at ?? "0");
                  const timeoutOn = day(String(timeoutAt));
                  let disputeText = "";
                  const terms = `${pct(inv.undecided_bps)} to the contractor and ${pct(10_000 - inv.undecided_bps)} back to the client`;
                  const decider = inv.arbiter ? ` or ${short(inv.arbiter, 5, 4)}, the arbiter of this invoice, decides` : "";
                  if (disputeTimedOut) {
                    disputeText = plain
                      ? `The client disputed this milestone and nothing was settled by ${timeoutOn}. The invoice's own terms apply now: ${terms}.`
                      : `dispute_milestone at ${disputedOn}; decision_secs passed ${timeoutOn}. settle_lapsed_dispute is permissionless: ${terms}.`;
                  } else if (disputed) {
                    disputeText = plain
                      ? `The client disputed this milestone. The two sides agree on a split${decider}. If nothing is settled by ${timeoutOn}, it is ${terms}.`
                      : `dispute_milestone at ${disputedOn}: claim and refund blocked (MilestoneDisputed #30). offer_split from both sides${inv.arbiter ? ", resolve_dispute by the arbiter" : ""}, or settle_lapsed_dispute after ${timeoutOn}: ${terms}.`;
                  }
                  const reviewOpen = delivered && !disputed && !awarded(review) && nowSecs < Number(review.review_ends_at);
                  const isAwarded = awarded(review);
                  const part = isAwarded ? splitAward(review) : null;
                  const settledOn = part === null ? null : `Settled: ${pct(part)} to the contractor, ${pct(10_000 - part)} back to the client.`;
                  const claimable = delivered && !disputed && !isAwarded && nowSecs >= Number(review.review_ends_at);
                  const canDeliver = canRelease && !delivered && !anotherInReview && isLeadContractor && nowSecs <= Number(inv.expiry_ts);
                  const canDispute = reviewOpen && (signerKind === "wallet" || signerKind === "stellar");
                  const disputeSide: "studio" | "client" | null = isLeadContractor
                    ? "studio"
                    : signerKind === "wallet" || signerKind === "stellar"
                      ? "client"
                      : null;
                  return (
                    <li key={idx} className="flex flex-wrap items-start gap-3 rounded-lg border border-line px-4 py-3">
                      <div className="flex min-w-0 flex-1 basis-[240px] items-start gap-3">
                      <span className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[12px] font-bold ${released ? "bg-forest text-white" : "bg-paper text-ink-faint"}`}>
                        {idx + 1}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-[13px] font-semibold">
                          {m.label} <span className="num font-normal text-ink-faint">({pct(m.bps)})</span>
                        </span>
                        {r && (
                          <span className="num block text-[12px] text-ink-faint">
                            Paid {money(r.payout_amount, 7)} {inv.pay_symbol} at ledger {r.released_ledger}
                            {milestoneTxs[idx] && (
                              <>
                                {" "}
                                · <TxLink hash={milestoneTxs[idx]!} />
                              </>
                            )}
                          </span>
                        )}
                        {delivered && (
                          <span className={`block text-[12px] ${disputed ? "text-brick" : "text-ink-soft"}`} data-testid={`review-${idx}`}>
                            {disputed
                              ? disputeText
                              : isAwarded
                                ? review.opened_at === "0"
                                  ? plain
                                    ? `${settledOn ?? "Approved."} The money is set aside until the key of the file is on the ledger. If none comes by ${day(review.award_ends_at ?? "0")}, it goes back to the client.`
                                    : `release_milestone recorded the award; open_delivery is due by ${day(review.award_ends_at ?? "0")}, then reclaim_unopened.`
                                  : plain
                                    ? `${settledOn ? `${settledOn} ` : ""}The file is open, and the client's device checks it. The contract pays by ${day(review.award_ends_at ?? "0")} at the latest, unless a piece is proven broken.`
                                    : `open_delivery at ${day(review.opened_at ?? "0")}; settle_delivery with the client's secret now, without it from ${day(review.award_ends_at ?? "0")}; prove_bad_piece refunds the client.`
                              : reviewOpen
                                ? plain
                                  ? `Marked delivered by the contractor. The client can dispute until ${day(review.review_ends_at)}; after that it pays out to the contractor.`
                                  : `mark_milestone_delivered at ${day(review.delivered_at)}; review window ends ${day(review.review_ends_at)}. refund_expired and cancel_invoice fail with MilestonePendingReview (#29).`
                                : plain
                                  ? "Review window passed with no dispute. Anyone can now pay this milestone to the contractor."
                                  : "Review window closed without a dispute: claim_milestone_after_review is permissionless."}
                          </span>
                        )}
                      </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                      {!released && delivered && (
                        <Badge tone={disputed ? "brick" : claimable ? "forest" : isAwarded ? "cobalt" : "ochre"}>{disputed ? "Disputed" : isAwarded ? (settledOn ? "Settled" : "Approved") : claimable ? "Review passed" : "In review"}</Badge>
                      )}
                      {claimable && (
                        <Button variant="secondary" onClick={() => reviewAction(idx, "claim")} busy={busy === `claim-${idx}`} disabled={busy !== null} testId={`claim-${idx}`}>
                          {plain ? "Pay contractor now" : "Claim after review"}
                        </Button>
                      )}
                      {canDispute && (
                        <Button variant="ghost" onClick={() => reviewAction(idx, "dispute")} busy={busy === `dispute-${idx}`} disabled={busy !== null} testId={`dispute-${idx}`}>
                          {plain ? "Dispute delivery" : "Dispute with Passkey"}
                        </Button>
                      )}
                      {released ? (
                        <Badge tone="forest">Released</Badge>
                      ) : isAwarded ? null : canRelease && signerKind === null ? (
                        !delivered && <Badge tone="muted">{canDeliver ? "Your turn" : "Waiting for the work"}</Badge>
                      ) : canRelease ? (
                        <Button variant={delivered ? "cobalt" : "secondary"} onClick={() => release(idx)} busy={busy === `release-${idx}`} disabled={signerKind === null || busy !== null} testId={`release-${idx}`}>
                          {releaseLabel(signerKind)}
                        </Button>
                      ) : (
                        <Badge tone="ochre">Awaiting funding</Badge>
                      )}
                      {disputeTimedOut && (
                        <Button variant="secondary" onClick={() => void endDispute(idx, "deadline")} busy={busy === "settle"} disabled={busy !== null} testId={`settle-${idx}`}>
                          {plain ? "Split it now, as the invoice says" : "settle_lapsed_dispute"}
                        </Button>
                      )}
                      </div>
                      {disputed && !disputeTimedOut && disputeSide && (
                        <div className="w-full">
                          <SplitTalk id={Number(inv.id)} index={idx} side={disputeSide} share={milestoneShares[idx] ?? 0n} symbol={inv.pay_symbol} review={review} busy={busy} onOffer={(bps) => void endDispute(idx, bps, disputeSide)} onSeal={(bps) => void seal(idx, bps, disputeSide)} onReload={() => void load(Number(inv.id))} />
                        </div>
                      )}
                      {isLeadContractor && (canDeliver || review?.file_hash) && (
                        <DeliverPanel
                          key={`${inv.id}-${idx}`}
                          escrow={state!.deployment.contracts.escrow.contractId}
                          id={Number(inv.id)}
                          index={idx}
                          creator={inv.creator}
                          canSign={canDeliver}
                          ledgerHash={review?.file_hash ?? null}
                          busy={busy !== null}
                          onDeliver={(delivery) => reviewAction(idx, "deliver", delivery)}
                        />
                      )}
                    </li>
                  );
                })}
              </ol>
              <div className="mt-2">
                <HeldShares inv={inv} held={detail?.heldShares} onPaid={() => void load(Number(inv.id))} />
              </div>
              {(inv.status === "Funded" || inv.status === "PartiallyReleased") && (
                <p className="mt-2 text-[12px] text-ink-faint" data-testid="contractor-protection">
                  {plain
                    ? "Contractor protection: the contractor hands in the finished file locked, with a marked preview, and its fingerprint goes on Stellar. After that the client has 7 days to approve or dispute it. Without an answer the milestone pays out. With one, the two sides agree on a split or the invoice's own terms split it at a deadline, so no money stays stuck."
                    : "Contractor protection: splits[0] calls mark_milestone_delivered with the hash of the delivery slip, of the key and of the pieces, one milestone at a time; the payer may dispute_milestone within REVIEW_WINDOW_SECS (7 days), then claim_milestone_after_review is permissionless; a dispute ends by offer_split from both sides, by the arbiter the invoice names, or by settle_lapsed_dispute at its deadline."}
                </p>
              )}
              {inv.status !== "Completed" && inv.status !== "Refunded" && inv.payer && signerKind === null && (
                <p className="mt-2 text-[12px] text-ink-faint" data-testid="who-approves">{plain ? "Only the client can approve, with the key that paid." : "release_milestone needs the payer's signature; that key is not in this browser."}</p>
              )}
              {signerKind === "demo" && inv.status !== "Completed" && inv.status !== "Refunded" && (
                <p className="mt-2 text-[12px] text-ink-faint" data-testid="release-signer-note">
                  {plain
                    ? "Demo client: this invoice was paid by a Paidmark test key that lives on the server, so the server signs the approval, not your device. Visitors without a device can try it right away; create an invoice for your own passkey in tab 2 to approve with your own device."
                    : inv.payer === externalAccount
                      ? "Payer is the server-held Testnet external wallet (G...); the API signs release_milestone with that test key."
                      : "Payer is the demo payer passkey account; the API signs its WebAuthn assertion with the server-held Testnet P-256 key, not your device."}
                </p>
              )}
              {signerKind === "stellar" && inv.payer && inv.status !== "Completed" && inv.status !== "Refunded" && (
                <p className="mt-2 text-[12px] text-ink-faint" data-testid="release-signer-note">
                  The payer is the Stellar account <span className="mono">{short(inv.payer, 6, 6)}</span>. Its Varial (Freighter) extension signs each approval; the sponsor pays the fee.
                </p>
              )}
              {signerKind === "wallet" && wallet && inv.status !== "Completed" && inv.status !== "Refunded" && (
                <p className="mt-2 text-[12px] text-ink-faint" data-testid="release-signer-note">
                  Releases are signed by {ownKeyDescription(wallet, plain)}, created in this browser; no server holds it.
                </p>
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
              <Button variant="secondary" disabled={!receipt} onClick={() => receipt && download(`paidmark-invoice-${inv.id}.json`, "application/json", receiptToJson(receipt))}>
                Download Receipt JSON
              </Button>
              <Button variant="secondary" disabled={!receipt} onClick={() => receipt && download(`paidmark-invoice-${inv.id}.csv`, "text/csv", receiptToCsv(receipt))}>
                Download CSV
              </Button>
              <Button variant="secondary" onClick={() => window.print()} testId="print-receipt">
                Print Receipt
              </Button>
              <PayLinkButtons invoiceId={inv.id} link={payLink(inv.id, inv.creator)} />
              {RECEIPT_STATUSES.has(inv.status) && <ShareReceiptButtons invoiceId={inv.id} link={receiptLink(inv.id)} />}
              <RecoveryDownload />
              <Button variant="ghost" onClick={simulateRefund} busy={busy === "refund"}>
                Simulate expiry refund
              </Button>
              {refundNote && <span className="text-[12px] text-ink-soft">{refundNote}</span>}
            </div>
            <div className="border-t border-line px-5 py-4">
              <EmbedSnippet invoiceId={Number(inv.id)} />
            </div>
            {requotable && (
              <div className="border-t border-line px-5 py-4" data-testid="requote-invoice">
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="secondary" onClick={requoteInvoice} busy={busy === "requote"} disabled={busy !== null} testId="requote-button">
                    {passkeyCancellable ? "Update to Live Rate with my Passkey (0 XLM Fee)" : "Update to live rate"}
                  </Button>
                  {quoteDrift !== null && (
                    <Badge tone={quoteDrift > inv.max_slippage_bps ? "brick" : "muted"}>
                      {plain ? `Rate moved ${pct(quoteDrift)} of ${pct(inv.max_slippage_bps)} allowed` : `drift ${quoteDrift} bps, guard ${inv.max_slippage_bps} bps`}
                    </Badge>
                  )}
                </div>
                <p className="mt-2 text-[12px] text-ink-soft">
                  {plain
                    ? "If the exchange rate moves too far before your client pays, payment stops. Updating the rate opens it again; the invoice amount stays the same."
                    : "Calls paidmark-escrow.requote_invoice: the live quote replaces the creation quote that max_slippage_bps is measured from. Draft only, creator auth."}
                </p>
                {requoted?.invoiceId === Number(inv.id) && (
                  <p className="num mt-2 flex flex-wrap items-center gap-2 text-[12px]" data-testid="requote-result">
                    <Badge tone="forest">{plain ? "RATE UPDATED" : "requote_invoice"}</Badge>
                    {money(requoted.previousPayAmountStroops, 7)} to {money(requoted.quotedPayAmountStroops, 7)} {requoted.paySymbol}
                    <TxLink hash={requoted.txHash} />
                  </p>
                )}
              </div>
            )}
            {(cancellable || cancelled) && (
              <div className="border-t border-line px-5 py-4" data-testid="cancel-invoice">
                {cancelled ? (
                  <div className="rounded-lg border border-brick/25 bg-brick-wash p-3 text-[13px]" data-testid="cancel-result">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="brick">{plain ? "CANCELLED" : "cancel_invoice: Refunded"}</Badge>
                      <TxLink hash={cancelled.txHash} />
                    </div>
                    <p className="num mt-2 text-[12px] text-ink-soft">
                      {money(cancelled.refundedStroops, 7)} {inv.pay_symbol} {plain ? "returned to the payer" : "refunded to the bound payer"}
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
                            ? `Cancel this invoice? Money not yet paid out goes back to the payer. This cannot be undone.${passkeyCancellable ? " Your passkey signs the cancellation." : ""}`
                            : `Calls paidmark-escrow.cancel_invoice: unreleased escrow is refunded to the payer and the invoice becomes Refunded. Irreversible.${passkeyCancellable ? " Authorized by invoice.creator (your passkey account), fee-bumped." : " Authorized by the relayer with this invoice's HMAC cancelCode."}`}
                        </span>
                        <Button variant="primary" onClick={cancelInvoice} busy={busy === "cancel"} disabled={busy !== null} testId="cancel-confirm">
                          {passkeyCancellable ? "Yes, sign with my passkey" : "Yes, cancel invoice"}
                        </Button>
                        <Button variant="ghost" onClick={() => setConfirmCancel(false)} disabled={busy !== null}>
                          Keep it
                        </Button>
                      </>
                    ) : passkeyCancellable ? (
                      <Button variant="secondary" onClick={() => setConfirmCancel(true)} disabled={busy !== null} testId="cancel-passkey-button">
                        Cancel Invoice with my Passkey (0 XLM Fee)
                      </Button>
                    ) : (
                      <Button variant="secondary" onClick={() => setConfirmCancel(true)} disabled={busy !== null} testId="cancel-invoice-button">
                        {inv.status === "Draft" ? "Cancel draft invoice" : "Cancel unreleased invoice"}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
            {openForCancel && !cancellable && !cancelled && (
              <details className="border-t border-line px-5 py-3 text-[12px] text-ink-soft" data-testid="cancel-code-entry">
                <summary className="cursor-pointer select-none">
                  {plain ? "Created this invoice on another device? Enter its cancel code" : "Paste this invoice's cancelCode (from POST /api/invoices/create)"}
                </summary>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <input
                    className={`${inputBase} min-w-0 flex-1 font-mono`}
                    value={pastedCode}
                    maxLength={64}
                    placeholder="32 hex characters"
                    aria-label="Cancel code"
                    onChange={(e) => setPastedCode(e.target.value)}
                  />
                  <Button variant="secondary" onClick={applyPastedCode} disabled={busy !== null || !pastedCode.trim()} testId="cancel-code-save">
                    Use code
                  </Button>
                </div>
              </details>
            )}
          </Card>
        )}
      </div>

      {inv && receipt && <PrintableReceipt receipt={receipt} names={names} />}
    </div>
  );
}
