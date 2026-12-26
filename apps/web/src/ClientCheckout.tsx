import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  acceptedSymbols,
  afterDiscount,
  fromE7,
  paidIn,
  plainE7,
  quotedDue,
  slippageBps,
  splitAmount,
  type FxQuoteJson,
} from "@paidmark/sdk/browser";
import { api, freshDemoInvoice, openClientInvoice, openFreshDemoInvoice, withinDemoFundingCap, type AnchorInfo, type AppState, type CctpConfig, type InvoiceDetail, type InvoiceView, type PayAsset, type LockedDeposit, type TxInfo } from "./api";
import { accountNames, sellerIdentity } from "./accounts";
import { BeTheClient } from "./components/BeTheClient";
import { AnchorCard, CctpPanel } from "./components/Rails";
import { RecoveryFileCard } from "./components/RecoveryFileCard";
import { PayDates } from "./components/PayDates";
import { DocumentCheck } from "./components/DocumentCheck";
import { DeliveredWork } from "./components/DeliveredWork";
import { ReviewCard } from "./components/ReviewCard";
import { createPasskeyAccount } from "./passkeyAccount";
import { isTelegramMiniApp, openInBrowser } from "./telegramWebApp";
import { orInUsdc, payInvoice } from "./payInvoice";
import { ExternalWalletPay } from "./components/ExternalWalletPay";
import { PrintableReceipt } from "./components/PrintableReceipt";
import { Qr } from "./components/Qr";
import { HeldShares } from "./components/HeldShares";
import { SellerHistoryLine, SellerMismatch, SellerSiteLine, useSellerCheck } from "./components/SellerSite";
import { rememberPaidSeller } from "./paidSellers";
import { namedSite } from "./sellerSite";
import { ReturnDeposit } from "./components/ReturnDeposit";
import { StudioServer } from "./components/StudioServer";
import { Brand, HeaderBar, ModeToggle, OpenStudioLink, PAGE_PAD } from "./components/Header";
import { useAmount, useMode, withMode } from "./mode";
import { AddressLink, Badge, Button, CopyButton, ErrorNote, KV, Segmented, ShareReceiptButtons, TxLink } from "./components/ui";
import { cpu, currencyLabel, pct, periodLabel, usd } from "./format";
import { RECEIPT_STATUSES, STATUS_LABEL, bookkeepingCsvFor, download, payLink, receiptLink, releaseTxs, toReceipt } from "./receipts";
import { awarded, newConfirmation, releaseAsDemo, splitAward, type Opening } from "./opening";
import { makeSeal } from "./sealedOffers";
import { ownKeyDescription, releaseLabel, releaseSignerOf, signPrepared } from "./signer";
import { connectStellarWallet } from "./stellarWallet";
import { isBrowserPasskeyAvailable, type WalletRecord } from "./wallet";

const STATUS_TONE = {
  Draft: "ochre",
  Funded: "cobalt",
  PartiallyReleased: "cobalt",
  Completed: "forest",
  Refunded: "brick",
} as const;

/** What a finished step is called in the result box. */
const TX_LABEL: Record<string, string> = {
  dispute: "Dispute recorded, the money stays locked",
  "decide-client": "Refunded to the client",
  "decide-studio": "Paid to the studio",
  "offer-split": "Your offer is on the ledger",
  "drop-split": "Offer taken back",
  "accept-split": "Settled, both sides are paid",
  "seal-split": "Your sealed offer is on the ledger",
  "drop-seal": "Sealed offer taken back",
  settle: "Settled by the terms of the invoice",
};

const DISPUTE_STEPS = new Set(["dispute", "offer-split", "drop-split", "seal-split", "drop-seal"]);

type MarketQuote = FxQuoteJson & { cpuInstructions: number };

/**
 * Stripe-style client checkout for one invoice (`/?invoice=<id>`): no studio
 * tabs, just what the paying client needs to pay, approve and get a receipt.
 */
export function ClientCheckout({
  invoiceId,
  state,
  wallet,
  onWallet,
}: {
  invoiceId: number;
  state: AppState | null;
  wallet: WalletRecord | null;
  onWallet: (w: WalletRecord) => void;
}) {
  const money = useAmount();
  const { mode } = useMode();
  const [detail, setDetail] = useState<InvoiceDetail | null>(null);
  const [market, setMarket] = useState<MarketQuote | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [lastTx, setLastTx] = useState<(TxInfo & { what: string }) | null>(null);
  const [sessionTxs, setSessionTxs] = useState<Record<number, string>>({});
  const [payMode, setPayMode] = useState<"passkey" | "external" | "bank">("passkey");
  /** The token the client chose; null keeps the invoice's first one. */
  const [payWith, setPayWith] = useState<string | null>(null);
  const [lastDeposit, setLastDeposit] = useState<LockedDeposit | null>(null);
  const [biometric, setBiometric] = useState<boolean | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [signAgain, setSignAgain] = useState(false);
  const [eurcOut, setEurcOut] = useState(false);
  const [arrived, setArrived] = useState(false);
  const [anchorInfo, setAnchorInfo] = useState<AnchorInfo | null>(null);
  const [cctpConfig, setCctpConfig] = useState<CctpConfig | null>(null);
  const onArrived = useCallback(() => setArrived(true), []);
  /** Milestones whose locked file was approved while this page was open. A proof of a broken file clears them on the ledger. */
  const seenAwarded = useRef(new Set<number>());

  const load = useCallback(async () => {
    try {
      setDetail(await api.invoice(invoiceId));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [invoiceId]);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 15_000);
    return () => clearInterval(t);
  }, [load]);

  const issued = detail?.invoice;
  // Until it is paid, an invoice that accepts several tokens reads as an invoice in the chosen one.
  const inUsdc = useMemo(() => (issued ? paidIn(issued, "USDC") : null), [issued]);
  const bankReady = issued?.status === "Draft" && (issued.pay_symbol === "USDC" || inUsdc !== null);
  useEffect(() => {
    if (!bankReady) return;
    let live = true;
    api.anchorInfo().then((v) => live && setAnchorInfo(v), () => undefined);
    api.cctpConfig().then((v) => live && setCctpConfig(v), () => undefined);
    return () => {
      live = false;
    };
  }, [bankReady]);
  const inv = useMemo(() => {
    if (!issued || issued.status !== "Draft") return issued;
    return (payMode === "bank" ? inUsdc : null) ?? (payWith ? paidIn(issued, payWith) : null) ?? issued;
  }, [issued, inUsdc, payMode, payWith]);
  const currency = inv ? currencyLabel(inv.invoice_currency) : "";
  useEffect(() => {
    if (!inv || (currency !== "EUR" && currency !== "USD")) return;
    let live = true;
    api
      .quote(currency, plainE7(inv.invoice_amount_e7), inv.pay_symbol)
      .then((q) => live && setMarket(q))
      .catch(() => live && setMarket(null));
    return () => {
      live = false;
    };
    // Re-quote when the invoice is reloaded (every 15 s).
  }, [inv, currency]);

  useEffect(() => {
    void isBrowserPasskeyAvailable().then(setBiometric);
  }, []);

  useEffect(() => {
    document.title = `Pay invoice #${invoiceId} | Paidmark`;
  }, [invoiceId]);

  const [named] = useState(() => namedSite());
  const [sellerSite, recheckSeller] = useSellerCheck(inv?.creator ?? null, named);

  // Remember who was paid from here: with this browser's passkey, or from any wallet while the page was open.
  const sawUnpaid = useRef(false);
  const ownAccount = wallet?.meta.accountAddress ?? null;
  const apiCreator = state?.apiCreator ?? null;
  useEffect(() => {
    if (!inv || !apiCreator) return;
    if (inv.status === "Draft") {
      sawUnpaid.current = true;
      return;
    }
    // The demo relayer issues for every visitor, so having paid it says nothing about the next invoice.
    if (inv.creator === ownAccount || inv.creator === apiCreator) return;
    if (sawUnpaid.current || (ownAccount !== null && inv.payer === ownAccount)) {
      rememberPaidSeller(inv.creator, sellerSite?.status === "verified" ? sellerSite.domain : null, inv.id);
    }
  }, [inv, ownAccount, apiCreator, sellerSite]);

  if (!inv || !detail) {
    return (
      <Shell>
        <div className="rounded-xl border border-line bg-white p-8 text-[14px] text-ink-faint" data-testid="checkout-loading">
          {error ? <ErrorNote error={error} /> : `Loading invoice #${invoiceId} from Stellar Testnet...`}
        </div>
      </Shell>
    );
  }

  const escrowId = state?.deployment.contracts.escrow.contractId ?? "";
  const demoAccount = state?.demoPayer.account ?? state?.deployment.accounts.demoPayerPasskeyAccount ?? null;
  const externalAccount = state?.externalWallet?.account ?? null;
  const isDraft = inv.status === "Draft";
  const active = inv.status === "Funded" || inv.status === "PartiallyReleased";
  const settled = inv.status === "Completed" || inv.status === "PartiallyReleased";
  const canDemoPay = isDraft && (!inv.payer || inv.payer === demoAccount);
  // While a first payment runs, its account already exists; the same button and its step text stay in place.
  const canCreatePasskey = isDraft && (step !== null || (!wallet && !inv.payer && biometric !== null));
  const canWalletPay = isDraft && !!wallet && step === null && (!inv.payer || inv.payer === wallet.meta.accountAddress);
  const releaseSigner = releaseSignerOf(inv.payer, wallet, demoAccount, externalAccount);
  const paidByExternalDemo = !!externalAccount && inv.payer === externalAccount;
  const demoPayable = withinDemoFundingCap(inv.invoice_currency, inv.invoice_amount_e7);
  const nextMilestone = inv.released.findIndex((r) => !r);
  detail.milestoneReview?.forEach((r, i) => awarded(r) && seenAwarded.current.add(i));
  const nextAwarded = awarded(detail.milestoneReview?.[nextMilestone]);
  const txByMilestone = releaseTxs(detail, sessionTxs);
  const fundingTx = detail.txs?.funding ?? null;

  // Amount due: live quote while unpaid, the locked amount once funded.
  const dueIn = (option: InvoiceView) => (detail.liveQuotes?.[option.pay_symbol] ?? (option.pay_symbol === detail.invoice.pay_symbol ? detail.liveQuote : null))?.pay_amount_stroops ?? null;
  const live = isDraft ? dueIn(inv) : null;
  const dueStroops = isDraft ? (live ?? quotedDue(inv).toString()) : inv.funded_amount;
  const drift = live ? slippageBps(quotedDue(inv), BigInt(live)) : null;
  const choices = isDraft ? acceptedSymbols(detail.invoice) : [];
  const withinGuard = drift === null || drift <= inv.max_slippage_bps;
  const withMargin = ((BigInt(dueStroops) * 101n) / 100n).toString();
  // What the studio is paid from: an early payment discount never gets there.
  const payoutBase = isDraft ? afterDiscount(inv, BigInt(dueStroops)) : BigInt(inv.funded_amount);
  const stillLocked = payoutBase - BigInt(inv.released_amount) - BigInt(inv.refunded_amount);
  const untouched = !isDraft && stillLocked === payoutBase;
  const splitShares = splitAmount(payoutBase, inv.splits.map((s) => s.bps));
  const receiptOf = (i: number) => detail.receipts.find((r) => r.milestone_index === i);
  const paidOut = (i: number) => BigInt(receiptOf(i)?.payout_amount ?? 0);
  // A milestone both sides settled for less than all of it: the rest went back to the client.
  const milestoneShares = splitAmount(payoutBase, inv.milestones.map((m) => m.bps));
  const names = accountNames(state, wallet?.meta.accountAddress);
  const seller = sellerIdentity(inv.creator, { apiCreator: state?.apiCreator, ownAccount: wallet?.meta.accountAddress });
  // A fresh demo invoice keeps this invoice's asset.
  const freshPay: PayAsset = inv.pay_symbol === "USDC" || inv.pay_symbol === "EURC" ? inv.pay_symbol : "XLM";
  // EUR billed in EURC: face value, no exchange rate anywhere.
  const oneToOne = inv.pay_symbol === "EURC" && currency === "EUR";
  // Whether a price behind this invoice has no fresh second source at the moment.
  const onePrice = !oneToOne && !!state && ((currency === "EUR" && !state.fx.secondary_eur_fresh) || !state.fx.secondary_fresh);
  const fresh = freshDemoInvoice(freshPay);
  const receipt = toReceipt(detail, escrowId, txByMilestone);

  const run = async (what: string, fn: () => Promise<TxInfo>, after?: (tx: TxInfo) => void) => {
    setBusy(what);
    setSignAgain(false);
    setError(null);
    try {
      const tx = await fn();
      setLastTx({ ...tx, what });
      after?.(tx);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  // A step of a dispute is news only until the dispute is settled; the split itself is listed with the milestone.
  const talkIsOver = !!lastTx && DISPUTE_STEPS.has(lastTx.what) && !detail.milestoneReview?.some((r) => r.disputed);

  const takesUsdc = () => {
    if (!acceptedSymbols(detail.invoice).includes("USDC")) return false;
    setPayWith("USDC");
    setEurcOut(true);
    return true;
  };
  const payDemo = () => run("Paid", async () => (await orInUsdc(inv.pay_symbol, takesUsdc, (pay) => api.fundDemo(Number(inv.id), pay))).tx);
  // Every milestone of this invoice is already paid out (or it was
  // refunded), so there is nothing left to approve: make a fresh one.
  const refunded = inv.status === "Refunded";
  const exhausted = inv.status === "Completed" || inv.status === "Refunded";
  const demoStudio = !!state && inv.splits[0]?.recipient === state.demoStudio.contractor;
  const demoArbiter = demoStudio && !!inv.arbiter && inv.arbiter === state?.roles?.escrowArbiter;
  const openFresh = async () => {
    setBusy("fresh");
    setError(null);
    try {
      const id = await openFreshDemoInvoice(freshPay);
      window.location.assign(withMode(`/?invoice=${id}`, mode));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(null);
    }
  };
  const openInUsdc = async () => {
    setBusy("usdc");
    setError(null);
    try {
      const id = await openClientInvoice(wallet?.meta.accountAddress ?? null, "USDC");
      window.location.assign(withMode(`/?invoice=${id}`, mode));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(null);
    }
  };
  const lockDeposit = async (what: string, fn: () => Promise<LockedDeposit>) => {
    setBusy(what);
    setError(null);
    try {
      setLastDeposit(await fn());
      setLastTx(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      // The server may have locked the deposit first; the reload then shows a funded invoice.
      await load();
    } finally {
      setBusy(null);
    }
  };
  const payWallet = () => run("Paid", async () => (await orInUsdc(inv.pay_symbol, takesUsdc, (pay) => payInvoice(Number(inv.id), wallet!.meta.accountAddress, wallet, () => setSignAgain(true), pay))).tx);
  // First-time client: one press makes the passkey account and pays from it. If the
  // payment does not go through, the account stays and "Pay with my Passkey" is offered.
  const payNewPasskey = () =>
    run("Paid", async () => {
      try {
        setStep("Opening your account. The network fee is covered.");
        const rec = await createPasskeyAccount(biometric ? "biometric" : "instant", "own", { invoiceId: Number(inv.id), symbol: inv.pay_symbol });
        onWallet(rec);
        setStep(biometric ? "Your account is ready. Confirm the payment with your device." : "Your account is ready. Paying the invoice.");
        return (await orInUsdc(inv.pay_symbol, takesUsdc, (pay) => payInvoice(Number(inv.id), rec.meta.accountAddress, rec, () => setSignAgain(true), pay))).tx;
      } finally {
        setStep(null);
      }
    });
  const payStellar = () => run("Paid", async () => (await payInvoice(Number(inv.id), await connectStellarWallet(), null, () => setSignAgain(true), inv.pay_symbol)).tx);
  const release = () => {
    const idx = nextMilestone;
    const locked = !!detail.milestoneReview?.[idx]?.key_hash;
    return run(
      `Milestone ${idx + 1} ${locked ? "approved" : "released"}`,
      async () => {
        if (releaseSigner === "wallet" || releaseSigner === "stellar") {
          const prep = await api.releasePrepare(Number(inv.id), idx, locked ? await newConfirmation(Number(inv.id), idx) : undefined);
          return (await api.releaseSubmit(Number(inv.id), await signPrepared(prep, wallet))).tx;
        }
        return (await releaseAsDemo(Number(inv.id), idx)).tx;
      },
      // A locked file is paid for by the transaction that follows its check.
      (tx) => !locked && setSessionTxs((m) => ({ ...m, [idx]: tx.txHash })),
    );
  };
  const splitOf = (idx: number) => splitAward(detail.milestoneReview?.[idx]);
  const onMoney = (idx: number) => (o: Opening) => {
    if (o.money === "paid" && o.txHash) setSessionTxs((m) => ({ ...m, [idx]: o.txHash! }));
    void load();
  };

  const dispute = () =>
    run("dispute", async () => {
      const prep = await api.milestonePrepare(Number(inv.id), nextMilestone, "dispute");
      return (await api.milestoneSubmit(Number(inv.id), await signPrepared(prep, wallet))).tx;
    });
  const decide = (payStudio: boolean) => {
    const idx = nextMilestone;
    return run(
      payStudio ? "decide-studio" : "decide-client",
      async () => {
        if (demoArbiter) return (await api.studioArbitrate(Number(inv.id), idx, payStudio)).tx;
        const prep = await api.resolvePrepare(Number(inv.id), idx, payStudio);
        return (await api.milestoneSubmit(Number(inv.id), await signPrepared(prep, wallet))).tx;
      },
      (tx) => payStudio && setSessionTxs((m) => ({ ...m, [idx]: tx.txHash })),
    );
  };
  const offer = (studioBps: number | null) => {
    const idx = nextMilestone;
    const accepting = studioBps !== null && studioBps === (detail.milestoneReview?.[idx]?.contractor_offer ?? null);
    return run(
      studioBps === null ? "drop-split" : accepting ? "accept-split" : "offer-split",
      async () => {
        const prep = await api.offerPrepare(Number(inv.id), idx, "client", studioBps);
        return (await api.milestoneSubmit(Number(inv.id), await signPrepared(prep, wallet))).tx;
      },
      (tx) => accepting && setSessionTxs((m) => ({ ...m, [idx]: tx.txHash })),
    );
  };
  const seal = (studioBps: number | null) =>
    run(studioBps === null ? "drop-seal" : "seal-split", async () => {
      const id = Number(inv.id);
      const made = studioBps === null ? null : await makeSeal(id, nextMilestone, "client", studioBps);
      const prep = await api.sealPrepare(id, nextMilestone, "client", made?.seal ?? null);
      return (await api.milestoneSubmit(id, await signPrepared(prep, wallet))).tx;
    });
  const settle = () => {
    const idx = nextMilestone;
    return run("settle", async () => (await api.settleDispute(Number(inv.id))).tx, (tx) => setSessionTxs((m) => ({ ...m, [idx]: tx.txHash })));
  };
  // An account without a payment, for a client whose money still has to come from somewhere else.
  const openAccount = async () => {
    setBusy("account");
    setError(null);
    try {
      onWallet(await createPasskeyAccount(biometric ? "biometric" : "instant", "own", undefined, true));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const onOpenAccount = !wallet && !inv.payer ? () => void openAccount() : undefined;

  const studioServer = (
    <StudioServer invoiceId={Number(inv.id)} refreshKey={`${inv.status}:${inv.released_amount}`} />
  );
  const rateAndAddress = (
    <>
      <section className="grid gap-5 border-b border-line px-6 py-5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="min-w-0">
          <p className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-ink-faint">{oneToOne ? "Exchange rate" : "Live Reflector FX"}</p>
          {oneToOne ? (
            <p className="text-[13px] text-ink-soft" data-testid="checkout-one-to-one">
              None. The invoice is in euros and is paid in EURC, Circle's euro stablecoin: {fromE7(inv.invoice_amount_e7, 2)} EUR is {fromE7(inv.invoice_amount_e7, 2)} EURC, today and on the day you pay.
            </p>
          ) : market ? (
            <div className="divide-y divide-line" data-testid="checkout-quote">
              <KV k={`Market today`} v={`${fromE7(market.pay_amount_stroops, 4)} ${inv.pay_symbol}`} />
              <KV k={`Rate (${inv.pay_symbol} per ${currency})`} v={fromE7(market.fx_rate_e7, 7)} />
              <KV k={`${inv.pay_symbol} price`} v={usd(market.pay_usd_e7)} />
              <KV k="Oracle" v={new Date(Number(market.oracle_timestamp) * 1000).toISOString().slice(11, 19) + " UTC"} />
            </div>
          ) : (
            <p className="text-[13px] text-ink-faint">Fetching live quote...</p>
          )}
          {!oneToOne && <div className="mt-2 flex flex-wrap gap-1.5">
            <Badge tone={withinGuard ? "forest" : "brick"}>
              {mode === "plain"
                ? `Paid only while the rate stays within ${pct(inv.max_slippage_bps)}`
                : `Slippage guard ${inv.max_slippage_bps} bps${drift !== null ? `, drift ${drift} bps` : ""}`}
            </Badge>
            {mode !== "plain" && <Badge tone="muted">Staleness and depeg guarded</Badge>}
          </div>}
          {!withinGuard && (
            <p className="mt-2 text-[12px] text-brick">Live FX moved beyond this invoice's guard; the contract would reject funding right now.</p>
          )}
        </div>

        <div className="min-w-0">
          <p className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-ink-faint">{isDraft ? "Another device" : "Payment"}</p>
          <div className="flex items-center gap-3">
            {isDraft && (
              <div className="shrink-0 rounded-lg border border-line p-1.5 max-sm:hidden" data-testid="checkout-phone-qr">
                <Qr value={payLink(inv.id, inv.creator, named)} size={112} label={`QR code of the payment page of invoice #${inv.id}`} />
              </div>
            )}
            <div className="min-w-0 text-[12px] text-ink-soft">
              <p className="text-[13px] font-semibold text-ink">
                {isDraft ? `Scan to open invoice #${inv.id}` : active || settled ? "Already paid" : "Closed"}
              </p>
              <p className="mt-1">
                {isDraft
                  ? "Open this page on your phone with its camera, or share the link, and pay there with a face, a fingerprint or a Stellar wallet."
                  : "This invoice no longer takes payments. Please do not send money to its address."}
              </p>
            </div>
          </div>
          <div className="mt-3 rounded-lg border border-forest/30 bg-forest-wash px-3 py-2 text-forest" data-testid="no-memo-callout">
            <p className="text-[13px] font-bold">No memo required (CAP-84)</p>
            <p className="text-[12px]">The invoice has its own on-chain address with the invoice number inside, so a payment can never be misrouted by a missing memo.</p>
          </div>
        </div>
      </section>

      <section className="border-b border-line px-6 py-4" data-testid="checkout-address-strip">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Invoice address on chain (CAP-84 W...)</p>
          {!isDraft && <CopyButton text={inv.muxedAddress} label="Copy Address" testId="checkout-copy-address" />}
        </div>
        {/* Full width, one line on desktop; on narrow screens break-all plus
            text-wrap: balance splits the 69 characters into even lines. */}
        <p
          className="mono w-full rounded-lg border border-line bg-paper px-3 py-2.5 text-[13px] leading-relaxed break-all text-balance text-ink select-all"
          data-testid="checkout-muxed"
        >
          {inv.muxedAddress}
        </p>
        {isDraft && (
          <p className="mt-2 text-[12px] text-ink-faint" data-testid="checkout-address-note">
            The payment buttons above pay this address with your signature. To send a plain transfer instead, choose Any Stellar Wallet: it gives you a deposit address of your own.
          </p>
        )}
      </section>
    </>
  );

  return (
    <Shell>
      {exhausted && Object.keys(sessionTxs).length === 0 && (
        <div className="mb-4 rounded-xl border border-cobalt/25 bg-cobalt-wash p-4" data-testid="fresh-demo-banner">
          <p className="text-[14px] font-bold text-cobalt">
            {inv.status === "Completed" ? `Invoice #${inv.id} is fully paid out.` : `Invoice #${inv.id} was refunded.`}
          </p>
          <p className="mt-1 text-[13px] text-ink-soft">
            {mode === "plain"
              ? `${inv.status === "Completed" ? "Every milestone here is approved." : "The money that was still locked went back to the client."} Open a fresh ${fresh.amount} EUR invoice paid in ${freshPay}, already paid into escrow, and approve its payouts yourself.`
              : `No milestone is left to release. Create a fresh ${fresh.amount} EUR -> ${freshPay} invoice funded by the demo payer passkey (deposit_for_invoice, fee-bumped${freshPay === "USDC" ? ", Testnet USDC bought on the SDEX" : ""}) and release it yourself.`}
          </p>
          <Button variant="cobalt" className="mt-3" onClick={openFresh} busy={busy === "fresh"} disabled={busy !== null} testId="open-fresh-demo">
            Open a fresh live demo invoice -&gt;
          </Button>
        </div>
      )}
      {!exhausted && inv.payer !== null && inv.payer === demoAccount && (
        <div className="mb-4 rounded-xl border border-line bg-paper p-4 text-[13px] text-ink-soft" data-testid="showcase-note">
          {mode === "plain"
            ? `Invoice #${inv.id} is a showcase invoice paid by Paidmark's Testnet demo key, which lives on the server, so you can try a gas-free approval right away without a wallet. To approve with your own fingerprint or face unlock instead, use "Be the Client" below. Once every milestone is paid out, this page offers a fresh live demo invoice.`
            : `Invoice #${inv.id} is a showcase invoice funded and signed by the Testnet demo payer passkey (server-held software P-256 key), so visitors without a device can test gasless approval immediately. "Be the Client" below creates an invoice bound to your own browser WebAuthn passkey account, so you fund and release it with your own key. Completed or Refunded demo invoices offer "Open a fresh live demo invoice ->".`}
        </div>
      )}
      {inv.payer !== null && inv.payer === demoAccount && (
        <BeTheClient wallet={wallet} createPasskeyHref={withMode("/?tab=passkey", mode)} className="mb-4" />
      )}
      <article className="overflow-hidden rounded-xl border border-line bg-white shadow-sm" data-testid="checkout-view">
        <div className="border-b border-line px-6 py-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[12px] font-semibold uppercase tracking-[0.12em] text-ink-faint">Invoice #{inv.id}</p>
              <h1 className="mt-1 text-[20px] font-bold tracking-tight break-anywhere">{inv.reference}</h1>
              <p className="mt-1 flex flex-wrap items-center gap-1.5 text-[12px] text-ink-faint" data-testid="checkout-seller">
                <span>{mode === "plain" ? "Issued by" : "On-chain creator"}:</span>
                {state && <Badge tone={seller.kind === "relayer" ? "muted" : "cobalt"}>{seller.label}</Badge>}
                <AddressLink address={inv.creator} head={5} tail={4} />
              </p>
              <SellerSiteLine check={sellerSite} onRetry={recheckSeller} />
              {isDraft && sellerSite && sellerSite.status !== "mismatch" && (seller.kind === "passkey" || seller.kind === "wallet") && (
                <SellerHistoryLine account={inv.creator} site={sellerSite.status === "verified" ? sellerSite.domain : null} />
              )}
            </div>
            <span data-testid="checkout-status">
              <Badge tone={STATUS_TONE[inv.status] ?? "muted"}>{STATUS_LABEL[inv.status] ?? inv.status}</Badge>
            </span>
          </div>
          <p className="num mt-4 text-[34px] leading-none font-bold tracking-tight" data-testid="checkout-amount">
            {fromE7(inv.invoice_amount_e7, 2)} {currency}
          </p>
          {isDraft && <PayDates inv={inv} dueStroops={dueStroops} />}
          <p className="num mt-2 text-[14px] text-ink-soft">
            {isDraft ? "Amount due now: " : untouched ? "Locked in escrow: " : "Paid: "}
            <span className="font-semibold text-ink">
              {money(dueStroops, 4)} {inv.pay_symbol}
            </span>
            {oneToOne && <span className="text-ink-faint"> 1 EUR is 1 EURC, no exchange rate</span>}
            {!isDraft && !oneToOne && inv.locked_fx_rate_e7 !== "0" && (
              <span className="text-ink-faint">
                {" "}
                at {fromE7(inv.locked_fx_rate_e7, 7)} {inv.pay_symbol} per {currency}
              </span>
            )}
            {BigInt(inv.discount_amount) > 0n && (
              <span className="block text-forest" data-testid="checkout-discount">
                Paid early: {money(inv.discount_amount, 4)} {inv.pay_symbol} came back to the client
              </span>
            )}
            {BigInt(inv.late_fee_e7) > 0n && (
              <span className="block" data-testid="checkout-late-fee">
                Paid late: includes {fromE7(inv.late_fee_e7, 2)} {currency}
              </span>
            )}
            {!isDraft && !untouched && stillLocked > 0n && (
              <span className="block" data-testid="checkout-still-locked">
                Still in escrow: {money(String(stillLocked), 4)} {inv.pay_symbol}
              </span>
            )}
          </p>
        </div>

        <section className="space-y-3 border-b border-line px-6 py-5" data-testid="checkout-actions">
          {isDraft && sellerSite?.status === "mismatch" && <SellerMismatch check={sellerSite} onRetry={recheckSeller} />}
          {isDraft && named && !sellerSite && <p className="text-[13px] text-ink-faint">Asking {named} whether this invoice is its own...</p>}
          {isDraft && sellerSite?.status !== "mismatch" && (!named || sellerSite) && (
            <div className="space-y-3" data-testid="pay-options">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[12px] font-semibold uppercase tracking-wide text-ink-faint">How do you want to pay?</p>
                <Segmented
                  value={payMode}
                  onChange={setPayMode}
                  testIdPrefix="pay-mode"
                  options={[
                    { value: "passkey", label: mode !== "plain" ? "Passkey (gasless)" : isTelegramMiniApp() ? "Without a Wallet" : "Face or Fingerprint" },
                    { value: "external", label: "Any Stellar Wallet" },
                    { value: "bank", label: "Bank or Other Chain" },
                  ]}
                />
              </div>
              {choices.length > 1 && payMode !== "bank" && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5" data-testid="pay-token">
                  <Segmented
                    value={inv.pay_symbol}
                    onChange={setPayWith}
                    testIdPrefix="pay-token"
                    options={choices.map((symbol) => {
                      const due = dueIn(paidIn(detail.invoice, symbol)!);
                      return { value: symbol, label: due ? `${money(due, 2)} ${symbol}` : symbol };
                    })}
                  />
                  <span className="text-[12px] text-ink-faint">Same invoice, whichever you have. The studio takes {choices.slice(0, -1).join(", ")} or {choices.at(-1)}.</span>
                </div>
              )}
              {payMode === "passkey" ? (
                <div className="flex flex-wrap gap-2" data-testid="passkey-pay">
                  {canCreatePasskey && demoPayable && (
                    <div className="w-full" data-testid="new-passkey-pay">
                      <Button variant="cobalt" className="w-full rounded-xl py-3.5 text-[16px]" onClick={payNewPasskey} busy={step !== null} disabled={busy !== null || !withinGuard} testId="checkout-pay-new-passkey">
                        {biometric ? "Pay with Face ID or Fingerprint" : isTelegramMiniApp() ? "Pay with a New Passkey in Telegram" : "Pay with a New Passkey in This Browser"}
                      </Button>
                      <p className="mt-1.5 text-[12px] text-ink-faint" aria-live="polite" data-testid="new-passkey-note">
                        {step ??
                          (biometric
                            ? "No app, no seed phrase, no fee. Your device asks twice: once to open your account, once to pay. On Testnet the account starts with test money."
                            : isTelegramMiniApp()
                              ? "Telegram does not let a page ask for a face or fingerprint, so the key is kept here. No fee; on Testnet the account starts with test money."
                              : "This device offers no face or fingerprint check, so the key is kept in this browser. No fee; on Testnet the account starts with test money.")}
                      </p>
                      {isTelegramMiniApp() && step === null && (
                        <Button variant="secondary" className="mt-2 w-full" onClick={() => openInBrowser()} testId="open-in-browser">
                          Pay with Face ID in My Browser
                        </Button>
                      )}
                    </div>
                  )}
                  {canWalletPay && (
                    <Button variant="cobalt" className="w-full rounded-xl py-3.5 text-[16px]" onClick={payWallet} busy={busy === "Paid"} disabled={busy !== null || !withinGuard} testId="checkout-pay-wallet">
                      Pay with my Passkey (Gasless)
                    </Button>
                  )}
                  {canDemoPay && (
                    <Button variant={canWalletPay || (canCreatePasskey && demoPayable) ? "secondary" : "forest"} onClick={payDemo} busy={busy === "Paid" && step === null} disabled={busy !== null || !withinGuard || !demoPayable} testId="checkout-pay-demo">
                      Pay Gaslessly on Testnet (Demo Payer)
                    </Button>
                  )}
                  {canDemoPay && !demoPayable && (
                    <p className="w-full text-[12px] text-ochre" data-testid="demo-cap-note">
                      The demo payer only funds invoices up to 50 EUR (55 USD). Pay this one with your own passkey or an external wallet.
                    </p>
                  )}
                  {!canDemoPay && !canWalletPay && (
                    <p className="text-[13px] text-ochre">This invoice is bound to a payer that is not a passkey in this browser. Try the External Wallet option.</p>
                  )}
                </div>
              ) : payMode === "bank" ? (
                <div className="space-y-3" data-testid="bank-pay">
                  {inv.pay_symbol === "USDC" ? (
                    <>
                      {/* 1% above today's amount, so a small exchange rate move cannot leave the buyer short. */}
                      <AnchorCard wallet={wallet} pay={{ invoiceId: Number(inv.id), symbol: inv.pay_symbol, dueStroops: withMargin, onPaid: load }} onOpenAccount={onOpenAccount} prefetchedInfo={anchorInfo} />
                      <CctpPanel account={wallet?.meta.accountAddress ?? null} dueStroops={withMargin} onArrived={onArrived} onOpenAccount={onOpenAccount} prefetchedConfig={cctpConfig} />
                    </>
                  ) : (
                    <div className="rounded-lg border border-line bg-paper p-3 text-[13px] text-ink-soft" data-testid="bank-usdc-only">
                      <p>The only test bank on Stellar Testnet sells USDC, and money from other chains arrives as USDC too. This invoice is paid in {inv.pay_symbol}.</p>
                      {seller.kind === "relayer" && (
                        <Button variant="secondary" className="mt-2" onClick={() => void openInUsdc()} busy={busy === "usdc"} disabled={busy !== null} testId="open-in-usdc">
                          Open a 2 EUR invoice paid in USDC
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <ExternalWalletPay
                  inv={inv}
                  dueStroops={dueStroops}
                  externalAccount={externalAccount}
                  busy={busy}
                  withinGuard={withinGuard}
                  withinDemoCap={demoPayable}
                  escrowId={escrowId}
                  onFund={(input) => void lockDeposit(input.mode, () => api.fundFromBox(Number(inv.id), input))}
                  onStellarWallet={() => void payStellar()}
                  onReconcile={(payer) => void lockDeposit("reconcile", () => api.reconcile(Number(inv.id), payer, inv.pay_symbol))}
                />
              )}
            </div>
          )}
          {inv.document && <DocumentCheck inv={inv} />}
          {isDraft && onePrice && (
            <p className="text-[12px] text-ochre" data-testid="one-price-source">
              Only one price source answers right now, so nothing confirms this exchange rate. Until a second one does, invoices above 1,000 USD cannot be paid{currency === "EUR" ? " unless they are paid in EURC" : ""}.
            </p>
          )}
          {isDraft && (
            <p className="text-[12px] text-ink-faint" data-testid="who-decides">
              Your money stays in the escrow contract until you approve the work. If you object, you and the studio can agree on any split
              {demoArbiter ? ", or the demo arbiter decides" : inv.arbiter ? <>, or <AddressLink address={inv.arbiter} head={5} tail={4} /> decides</> : ""}. After {periodLabel(inv.decision_secs)} without a result, the contract itself gives {pct(inv.undecided_bps)} to the studio and {pct(10_000 - inv.undecided_bps)} back to you.
              {inv.arbiter && !demoArbiter && " The seller chose this arbiter; pay only if you know them too."}
            </p>
          )}
          {detail.milestoneReview?.map(
            (r, i) =>
              (seenAwarded.current.has(i) || (r.released && r.file_hash && (!receiptOf(i) || paidOut(i) > 0n))) && (
                <DeliveredWork key={i} id={Number(inv.id)} index={i} label={inv.milestones[i]?.label ?? `Milestone ${i + 1}`} symbol={inv.pay_symbol} review={r} justPaid={/^Milestone (\d+) (released|approved)$/.exec(lastTx?.what ?? "")?.[1] === String(i + 1)} onMoney={onMoney(i)} />
              ),
          )}
          {active && nextMilestone >= 0 && !nextAwarded && (
            <ReviewCard
              inv={inv}
              review={detail.milestoneReview?.[nextMilestone] ?? null}
              index={nextMilestone}
              demoStudio={demoStudio}
              demoArbiter={demoArbiter}
              signer={releaseSigner}
              isArbiter={!!inv.arbiter && inv.arbiter === wallet?.meta.accountAddress}
              busy={busy}
              releaseLabel={releaseLabel(releaseSigner)}
              releaseNote={
                releaseSigner === null
                  ? "The payer passkey for this invoice is not in this browser."
                  : releaseSigner === "wallet" && wallet
                    ? `Signed by ${ownKeyDescription(wallet, mode === "plain")}, created in this browser; no server holds it. Releases milestone ${nextMilestone + 1} (${inv.milestones[nextMilestone]?.label}). ${mode === "plain" ? "Paidmark's sponsor pays the network fee." : "The sponsor pays the fee through a FeeBumpTransaction."}`
                    : releaseSigner === "stellar"
                      ? `Signed in the Varial (Freighter) extension by the account that paid. Releases milestone ${nextMilestone + 1} (${inv.milestones[nextMilestone]?.label}); the sponsor pays the network fee.`
                      : paidByExternalDemo
                        ? `This invoice was paid by the server's Testnet external wallet, so the server signs the release with that test key. Releases milestone ${nextMilestone + 1} (${inv.milestones[nextMilestone]?.label}); the sponsor pays the fee.`
                        : `This showcase invoice is paid by the server-held Testnet demo key, so anyone without a device can try it immediately; the server signs this approval, not your device. Releases milestone ${nextMilestone + 1} (${inv.milestones[nextMilestone]?.label}); the sponsor pays the fee.`
              }
              onApprove={() => void release()}
              onDispute={() => void dispute()}
              onDecide={(payStudio) => void decide(payStudio)}
              onOffer={(studioBps) => void offer(studioBps)}
              onSeal={(studioBps) => void seal(studioBps)}
              onSettle={() => void settle()}
              onReload={load}
            />
          )}
          {arrived && canWalletPay && sellerSite?.status !== "mismatch" && (
            <div className="rounded-lg border border-forest/30 bg-forest-wash p-3 text-[13px]" data-testid="arrived-pay">
              <p className="font-semibold text-forest">Your USDC is here. One tap pays the invoice.</p>
              <Button className="mt-2" variant="forest" onClick={payWallet} busy={busy === "Paid"} disabled={busy !== null || !withinGuard} testId="arrived-pay-button">
                Pay invoice #{inv.id} now
              </Button>
            </div>
          )}
          {RECEIPT_STATUSES.has(inv.status) && (
            <div className="flex flex-wrap gap-2" data-testid="checkout-share-receipt">
              <ShareReceiptButtons invoiceId={inv.id} link={receiptLink(inv.id)} />
            </div>
          )}
          {(settled || inv.status === "Completed") && (
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" onClick={() => window.print()} testId="checkout-print">
                Print Receipt
              </Button>
              <Button
                variant="secondary"
                testId="checkout-csv"
                onClick={() => download(`paidmark-invoice-${inv.id}-bookkeeping.csv`, "text/csv", bookkeepingCsvFor([detail], { [inv.id]: sessionTxs }))}
              >
                Download Bookkeeping CSV
              </Button>
            </div>
          )}
          {lastDeposit && (
            <div className="rounded-lg border border-forest/25 bg-forest-wash p-3 text-[13px]" data-testid="reconcile-result">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="forest">Payment locked in escrow</Badge>
                <TxLink hash={lastDeposit.txHash} label="View on Stellar Expert" />
              </div>
              <div className="mt-2 divide-y divide-forest/15">
                {lastDeposit.transfer && (
                  <KV k="Plain transfer (no memo)" v={<TxLink hash={lastDeposit.transfer.txHash} />} />
                )}
                {lastDeposit.transfer && <KV k="Sent" v={`${money(lastDeposit.transfer.amountStroops, 7)} ${inv.pay_symbol}`} />}
                <KV k="Locked into escrow" v={`${money(lastDeposit.fundedStroops, 7)} ${inv.pay_symbol}`} />
                {BigInt(lastDeposit.discountStroops ?? 0) > 0n && (
                  <KV k="Discount for paying early, sent back to you" v={<span data-testid="deposit-discount">{fromE7(lastDeposit.discountStroops!, 7)} {inv.pay_symbol} <TxLink hash={lastDeposit.txHash} /></span>} />
                )}
                {lastDeposit.returned && (
                  <KV
                    k="Too much, sent back to you"
                    v={
                      <span data-testid="deposit-returned">
                        {money(lastDeposit.returned.amountStroops, 7)} {inv.pay_symbol} <TxLink hash={lastDeposit.returned.txHash} />
                      </span>
                    }
                  />
                )}
                <KV k="Bound payer (refunds go here)" v={<AddressLink address={lastDeposit.payer} />} />
                <KV k="Network fee" v={<span className="font-semibold text-forest">sponsored (fee bump)</span>} />
              </div>
            </div>
          )}
          {lastTx && !talkIsOver && (
            <div className="rounded-lg border border-forest/25 bg-forest-wash p-3 text-[13px]" data-testid="checkout-tx">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="forest">{TX_LABEL[lastTx.what] ?? lastTx.what}</Badge>
                <TxLink hash={lastTx.txHash} label="View on Stellar Expert" />
              </div>
              <div className="mt-2 divide-y divide-forest/15">
                {mode !== "plain" && lastTx.checkAuthCpuInstructions > 0 && <KV k="Passkey __check_auth CPU" v={cpu(lastTx.checkAuthCpuInstructions)} />}
                <KV k="Fee paid by you" v={<span className="font-semibold text-forest">{mode === "plain" ? "None" : "0 XLM (fee bump)"}</span>} />
              </div>
            </div>
          )}
          {fundingTx && !isDraft && (
            <p className="text-[12px] text-ink-faint">
              Funding transaction: <TxLink hash={fundingTx} />
            </p>
          )}
          {signAgain && busy && (
            <p className="rounded-lg border border-line bg-paper px-3 py-2 text-[13px] text-ochre" data-testid="sign-again" aria-live="polite">
              A new exchange rate arrived while you were signing. Please sign once more for the new amount.
            </p>
          )}
          {eurcOut && (
            <p className="rounded-lg border border-line bg-paper px-3 py-2 text-[13px] text-ink-soft" data-testid="eurc-out" aria-live="polite">
              The demo has just run out of test EURC. This invoice takes USDC as well, so the payment goes on in USDC.
            </p>
          )}
          <ErrorNote error={error} />
        </section>

        {mode !== "plain" && studioServer}

        <section className="grid gap-5 border-b border-line px-6 py-5 sm:grid-cols-2">
          <div className="min-w-0">
            <p className="mb-2 text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Milestones</p>
            <ol className="space-y-1.5" data-testid="checkout-milestones">
              {inv.milestones.map((m, i) => (
                <li key={i} className="flex items-start justify-between gap-3 text-[13px]">
                  <span className="min-w-0">
                    <span className="font-semibold">
                      {i + 1}. {m.label}
                    </span>{" "}
                    <span className="num text-ink-faint">({pct(m.bps)})</span>
                    {txByMilestone[i] && (
                      <span className="block">
                        <TxLink hash={txByMilestone[i]!} label="Stellar Expert receipt" />
                      </span>
                    )}
                  </span>
                  {receiptOf(i) && paidOut(i) < (milestoneShares[i] ?? 0n) ? (
                    <span className="num shrink-0 text-right text-[12px]" data-testid={`split-result-${i}`}>
                      <Badge tone="cobalt">Split</Badge>
                      <span className="mt-1 block text-ink-soft">{money(paidOut(i), 2)} {inv.pay_symbol} to the studio</span>
                      <span className="block text-ink-soft">{money(milestoneShares[i]! - paidOut(i), 2)} {inv.pay_symbol} back to the client</span>
                    </span>
                  ) : inv.released[i] ? <Badge tone="forest">Released</Badge> : awarded(detail.milestoneReview?.[i]) ? <Badge tone="cobalt">{splitOf(i) === null ? "Approved, file opening" : `Settled, ${pct(splitOf(i)!)} to the studio`}</Badge> : detail.milestoneReview?.[i]?.disputed ? <Badge tone="brick">Disputed</Badge> : <Badge tone="muted">{refunded ? "Refunded" : "Pending"}</Badge>}
                </li>
              ))}
            </ol>
          </div>
          {!refunded && <div className="min-w-0">
            <p className="mb-2 text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Where funds go on release</p>
            <ul className="space-y-1.5" data-testid="checkout-splits">
              {inv.splits.map((s, i) => (
                <li key={s.recipient} className="flex items-center justify-between gap-3 text-[13px]">
                  <span className="min-w-0 truncate">
                    {names[s.recipient] && <span className="mr-1 font-semibold">{names[s.recipient]}</span>}
                    <AddressLink address={s.recipient} head={5} tail={4} />
                  </span>
                  <span className="num shrink-0 text-right">
                    <span className="font-semibold">{pct(s.bps)}</span>
                    <span className="block text-[11px] text-ink-faint">
                      {money(splitShares[i] ?? 0n, 4)} {inv.pay_symbol}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-[11px] text-ink-faint">
              {mode === "plain"
                ? "The contract pays everyone at the same moment, and nobody can change the shares."
                : "Split atomically by the escrow contract; the last recipient absorbs rounding, so no stroop of the locked escrow is stranded (funded = released + held + refunded)."}
            </p>
          </div>}
        </section>

        {mode === "plain" && (
          <details className="border-b border-line" data-testid="checkout-studio">
            <summary className="cursor-pointer px-6 py-4 text-[13px] font-semibold">For studios: what your own server hears, even after an outage</summary>
            {studioServer}
          </details>
        )}
        {isDraft || mode !== "plain" ? rateAndAddress : (
          <details className="border-b border-line" data-testid="checkout-more">
            <summary className="cursor-pointer px-6 py-4 text-[13px] font-semibold">Exchange rate and address on chain</summary>
            {rateAndAddress}
          </details>
        )}

        <section className="space-y-3 px-6 py-5">
          {wallet && inv.payer === wallet.meta.accountAddress && <RecoveryFileCard wallet={wallet} />}
          <HeldShares inv={inv} held={detail.heldShares} onPaid={() => void load()} />
          <ReturnDeposit inv={inv} />
        </section>
      </article>
      <p className="mt-4 text-center text-[12px] text-ink-faint">
        Share this page: <span className="mono break-anywhere">{payLink(inv.id, inv.creator, named)}</span>
      </p>
      {(settled || inv.status === "Completed") && <PrintableReceipt receipt={receipt} names={names} />}
    </Shell>
  );
}

function Shell({ children }: { children: ReactNode }) {
  const { mode } = useMode();
  return (
    <div className="min-h-screen">
      <HeaderBar width="max-w-[760px]" brand={<Brand href={withMode("/", mode)} />} aside={<OpenStudioLink href={withMode("/?tab=passkey", mode)} />}>
        <ModeToggle />
        <span className="whitespace-nowrap rounded-full border border-cobalt/25 bg-cobalt-wash px-2.5 py-1 font-semibold text-cobalt">Testnet Protocol 30</span>
      </HeaderBar>
      <main className={`mx-auto max-w-[760px] ${PAGE_PAD} py-8`}>{children}</main>
    </div>
  );
}
