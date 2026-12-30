import { useEffect, useMemo, useState } from "react";
import { encodeMuxedContractLocal, fromE7, hexToBytes, isAccountIdLocal, isContractIdLocal, sigDataToJson, toE7, validateBps, type FxQuoteJson } from "@paidmark/sdk/browser";
import { DEMO_STUDIO, api, payOptions, withinDemoFundingCap, demoPaysEurc, type PayAsset, type IssuedWebhook, type AppState, type TxInfo } from "../api";
import { BeTheClient } from "../components/BeTheClient";
import { Qr } from "../components/Qr";
import { DateTermsFields } from "../components/DateTermsFields";
import { EInvoiceDrop } from "../components/EInvoiceDrop";
import { expiryDaysFor, type EInvoice } from "../einvoice";
import { SplitEditor, recipientProblem, type SplitRow } from "../components/SplitEditor";
import { SavingsCalculator } from "../components/SavingsCalculator";
import { useMode } from "../mode";
import { rememberIssued } from "../ownInvoices";
import { orInUsdc, payInvoice } from "../payInvoice";
import { AddressLink, Badge, Button, Card, CardHeader, CopyButton, ErrorNote, Field, KV, PayLinkButtons, Segmented, TxLink, inputBase, inputClass } from "../components/ui";
import { cpu, plainDecimal, usd } from "../format";
import { SellerSiteSetup } from "../components/SellerSite";
import { ensureLinkSecret } from "../clientLink";
import { payLink } from "../receipts";
import { PayrollBatch } from "./PayrollBatch";
import { signChallenge, type WalletRecord } from "../wallet";

interface Row {
  label: string;
  bps: number;
}

const START_MILESTONES: Row[] = [
  { label: "Delivery", bps: 5000 },
  { label: "Sign-off", bps: 5000 },
];

interface Created {
  invoiceId: number;
  muxedAddress: string;
  txHash: string;
  /** Per-invoice cancel code, also saved in this browser (`paidmark.cancelCodes`); relayer-issued invoices only. */
  cancelCode?: string;
  webhook?: IssuedWebhook | null;
  quote: FxQuoteJson;
  pay: string;
  /** The client may pay in USDC instead. */
  takesUsdc: boolean;
  currency: string;
  amount: string;
  payerMode: "demo" | "wallet";
  reference: string;
  /** `passkey`: the seller's own passkey account is the on-chain creator; `relayer`: the demo relayer is. */
  issuedBy: "passkey" | "relayer";
  creator: string | null;
}

/** Tab 2: a Single Invoice builder (default) or a multi-contractor Payroll Batch. */
export function InvoiceTab(props: {
  state: AppState | null;
  wallet: WalletRecord | null;
  /** With the number of a new invoice, or without one when an invoice changed. */
  onCreated: (invoiceId?: number) => void;
  openInvoice: (id: number) => void;
  /** Switches to tab 1 so a visitor without a passkey can create one. */
  openPasskeyTab?: () => void;
}) {
  const plain = useMode().mode === "plain";
  const [mode, setMode] = useState<"single" | "batch">("single");
  return (
    <div className="space-y-5">
      <Segmented
        value={mode}
        onChange={setMode}
        testIdPrefix="mode"
        options={[
          { value: "single", label: plain ? "One invoice" : "Single Invoice" },
          { value: "batch", label: plain ? "Several at once" : "Payroll Batch" },
        ]}
      />
      {mode === "single" ? <SingleInvoice {...props} /> : <PayrollBatch state={props.state} onCreated={props.onCreated} />}
      <BeTheClient wallet={props.wallet} onCreatePasskey={props.openPasskeyTab} eurc={demoPaysEurc(props.state)} />
      <SavingsCalculator state={props.state} />
    </div>
  );
}

function SingleInvoice({
  state,
  wallet,
  onCreated,
  openInvoice,
}: {
  state: AppState | null;
  wallet: WalletRecord | null;
  /** With the number of a new invoice, or without one when an invoice changed. */
  onCreated: (invoiceId?: number) => void;
  openInvoice: (id: number) => void;
}) {
  const { copy, mode } = useMode();
  const plain = mode === "plain";
  /** Shares and limits are basis points on chain; plain wording shows percent. */
  const unit = plain ? 100 : 1;
  const [reference, setReference] = useState("Q4 Design Retainer");
  const [currency, setCurrency] = useState<"EUR" | "USD">("EUR");
  const [amount, setAmount] = useState("10");
  // EURC is the default asset, at face value.
  const [pay, setPay] = useState<PayAsset>("EURC");
  /** The client may pay in the other stablecoin too; euro invoices only. */
  const [either, setEither] = useState(true);
  /** Who may decide a dispute besides the two sides: null is nobody, a string an address both know. */
  const [arbiter, setArbiter] = useState<string | null>(null);
  /** When nothing is settled: how long the two sides have, and the studio's part after that. */
  const [decisionDays, setDecisionDays] = useState(14);
  const [undecided, setUndecided] = useState(5000);
  /** What the day of the payment does to the amount; days count from the moment the invoice is created. */
  const [early, setEarly] = useState({ on: false, days: 10, bps: 200 });
  const [due, setDue] = useState({ on: false, days: 14, bps: 0 });
  const [slippage, setSlippage] = useState(150);
  /** The seller's own invoice document; it sets number, amount and dates, and the fields for them are gone. */
  const [doc, setDoc] = useState<EInvoice | null>(null);
  const [milestones, setMilestones] = useState<Row[]>(START_MILESTONES);
  const [payerMode, setPayerMode] = useState<"demo" | "wallet">("demo");
  /** What the visitor typed; null until then, so a passkey created later still becomes the recipient. */
  const [typedSplits, setSplits] = useState<SplitRow[] | null>(null);
  const [quote, setQuote] = useState<(FxQuoteJson & { cpuInstructions: number }) | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [payError, setPayError] = useState<string | null>(null);
  const escrowId = state?.deployment.contracts.escrow.contractId;
  const [webhookUrl, setWebhookUrl] = useState("");
  const [created, setCreated] = useState<Created | null>(null);
  const [funded, setFunded] = useState<{ tx: TxInfo; fundedStroops: string; topUpTxHash?: string | null; pay: string } | null>(null);

  const own = wallet?.meta.accountAddress ?? null;
  const splits = useMemo<SplitRow[] | null>(() => {
    if (typedSplits) return typedSplits;
    if (own) return [{ name: "Me", recipient: own, bps: 10_000 }];
    if (!state) return null;
    const { contractor, taxVault, studioOps } = state.demoStudio;
    return [
      { name: "Contractor", recipient: contractor, bps: 8000 },
      { name: "Tax Vault", recipient: taxVault, bps: 1500 },
      { name: "Studio Ops", recipient: studioOps, bps: 500 },
    ];
  }, [typedSplits, own, state]);

  useEffect(() => {
    if (!wallet && payerMode === "wallet") setPayerMode("demo");
  }, [wallet, payerMode]);

  const cleanAmount = plainDecimal(amount);

  useEffect(() => {
    if (!/^\d{1,9}(\.\d{1,7})?$/.test(cleanAmount) || Number(cleanAmount) <= 0) {
      setQuote(null);
      setQuoteError("Enter a positive amount");
      return;
    }
    const t = setTimeout(() => {
      api
        .quote(currency, cleanAmount, pay)
        .then((q) => {
          setQuote(q);
          setQuoteError(null);
        })
        .catch((e: unknown) => setQuoteError(e instanceof Error ? e.message : String(e)));
    }, 350);
    return () => clearTimeout(t);
  }, [currency, cleanAmount, pay]);

  const attach = (d: EInvoice | null) => {
    setDoc(d);
    setCreated(null);
    setReference(d ? d.number.slice(0, 64) : "Q4 Design Retainer");
    setCurrency(d?.currency ?? "EUR");
    setAmount(d?.amount ?? "10");
    setPay(d?.currency === "USD" ? "USDC" : "EURC");
    setMilestones(d ? [{ label: "Whole invoice", bps: 10_000 }] : START_MILESTONES);
  };

  const usdcPreset = () => {
    setReference("EU Advisory Sprint (USDC)");
    setCurrency("EUR");
    setPay("USDC");
    setAmount("10");
    setPayerMode("demo");
  };
  const xlmPreset = () => {
    setReference("Website Rebuild Phase 2 (XLM)");
    setCurrency("EUR");
    setPay("XLM");
    setAmount("25");
    setPayerMode("demo");
  };
  /** The demo payer only funds invoices up to 50 EUR / 55 USD (API: 400 DemoAmountLimitExceeded). */
  const amountE7 = /^\d{1,9}(\.\d{1,7})?$/.test(cleanAmount) ? toE7(cleanAmount).toString() : "0";
  const overDemoCap = payerMode === "demo" && !withinDemoFundingCap(currency === "EUR" ? "EUR" : "USDC", amountE7);
  /** The live demo buys at most 25 Testnet USDC per funding. */
  const overUsdcCap = pay === "USDC" && payerMode === "demo" && !!quote && BigInt(quote.pay_amount_stroops) > 250_000_000n;

  const msError = useMemo(() => validateBps(milestones.map((m) => m.bps)), [milestones]);
  const spError = useMemo(() => (splits ? (recipientProblem(splits) ?? (validateBps(splits.map((s) => s.bps)) && plain ? "The shares must add up to 100%" : validateBps(splits.map((s) => s.bps)))) : "loading"), [splits, plain]);

  const arbiterProblem = useMemo(() => {
    const a = arbiter?.trim();
    if (a === undefined) return null;
    if (!isAccountIdLocal(a) && !isContractIdLocal(a)) return "Enter their Stellar address (G... or C...)";
    return a === own || (splits ?? []).some((s) => s.recipient.trim() === a) ? "The arbiter cannot be you or anyone this invoice pays" : null;
  }, [arbiter, own, splits]);

  const datesProblem = !doc && early.on && due.on && early.days > due.days ? "The discount cannot run past the due date" : null;

  const otherToken: PayAsset | null = currency !== "EUR" || pay === "XLM" ? null : pay === "EURC" ? "USDC" : "EURC";
  /** With the demo studio as the one who gets paid, its test arbiter can decide too. */
  const demoStudio = !typedSplits && !own;

  const invoiceBody = () => ({
    reference,
    currency,
    amount: cleanAmount,
    pay,
    slippageBps: slippage,
    expiryDays: doc ? expiryDaysFor(doc) : 30,
    milestones,
    splits: (splits ?? []).map(({ recipient, bps }) => ({ recipient, bps })),
    payer: payerMode === "wallet" ? wallet?.meta.accountAddress : null,
    arbiter: arbiter?.trim() || null,
    // Without a choice the server adds the other stablecoin only where everyone can receive it.
    ...(either && otherToken ? {} : { alsoAccept: [] }),
    ...(doc
      ? { documentHash: doc.hash, ...(doc.early ? { earlyUntil: doc.early.until, earlyBps: doc.early.bps } : {}), ...(doc.dueAt ? { dueAt: doc.dueAt } : {}) }
      : { ...(early.on ? { earlyDays: early.days, earlyBps: early.bps } : {}), ...(due.on ? { dueDays: due.days, lateBps: due.bps } : {}) }),
    decisionHours: decisionDays * 24,
    undecidedBps: undecided,
  });

  /** Quick demo: the API's relayer is the on-chain creator; the browser keeps the invoice's cancel code. */
  const create = async () => {
    if (!splits) return;
    setBusy("create");
    setError(null);
    setFunded(null);
    try {
      const r = await api.createInvoice({ ...invoiceBody(), webhookUrl: webhookUrl.trim() || DEMO_STUDIO });
      ensureLinkSecret(r.invoiceId);
      setCreated({ ...r, pay, currency, amount: cleanAmount, payerMode, reference, takesUsdc: either && otherToken === "USDC", issuedBy: "relayer", creator: state?.apiCreator ?? null });
      if (escrowId) rememberIssued(escrowId, r.invoiceId);
      onCreated(r.invoiceId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  /**
   * Passkey seller identity: the seller's own `C...` passkey account signs
   * `create_invoice` as `creator`; the sponsor fee-bumps it (0 XLM).
   */
  const createWithPasskey = async () => {
    if (!splits || !wallet) return;
    setBusy("create-passkey");
    setError(null);
    setFunded(null);
    try {
      const prep = await api.prepareCreate({ ...invoiceBody(), creatorAccount: wallet.meta.accountAddress });
      const sig = await signChallenge(wallet, hexToBytes(prep.challengeHex32));
      const r = await api.submitCreate({ prepareId: prep.prepareId, webhookUrl: webhookUrl.trim() || DEMO_STUDIO, ...sigDataToJson(sig) });
      ensureLinkSecret(r.invoiceId);
      setCreated({ webhook: r.webhook, invoiceId: r.invoiceId, muxedAddress: r.muxedAddress, txHash: r.txHash, quote: r.quote, pay, currency, amount: cleanAmount, payerMode, reference, takesUsdc: either && otherToken === "USDC", issuedBy: "passkey", creator: r.creator });
      if (escrowId) rememberIssued(escrowId, r.invoiceId);
      onCreated(r.invoiceId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const payDemo = async () => {
    if (!created) return;
    setBusy("pay");
    setPayError(null);
    try {
      const done = await orInUsdc(created.pay, () => created.takesUsdc, async (pay) => ({ ...(await api.fundDemo(created.invoiceId, pay)), pay }));
      setFunded({ tx: done.tx, fundedStroops: done.fundedStroops, topUpTxHash: done.topUpTxHash, pay: done.pay });
      onCreated();
    } catch (e) {
      setPayError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const payWithWallet = async () => {
    if (!created || !wallet) return;
    setBusy("pay");
    setPayError(null);
    try {
      const done = await orInUsdc(created.pay, () => created.takesUsdc, async (pay) => ({ ...(await payInvoice(created.invoiceId, wallet.meta.accountAddress, wallet, undefined, pay)), pay }));
      setFunded({ tx: done.tx, fundedStroops: done.result.funded_amount, pay: done.pay });
      onCreated();
    } catch (e) {
      setPayError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const localW = created && escrowId ? encodeMuxedContractLocal(escrowId, created.invoiceId) : null;

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
      <Card>
        <CardHeader title="Invoice builder" subtitle={copy.invoiceBuilderSubtitle} />
        <div className="space-y-4 p-5">
          <EInvoiceDrop doc={doc} onDoc={attach} disabled={busy !== null} />
          {!doc && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-forest/25 bg-forest-wash px-3 py-2">
              <span className="min-w-0 text-[12px] text-forest">
                {plain
                  ? "Bill in euros, get paid in EURC (digital euros, one to one), in USDC (digital dollars) or in XLM."
                  : "Default rail: EUR -> EURC at face value, without an oracle. EUR -> USDC and EUR -> XLM use Reflector EUR/USD and the asset price, cross-checked against Chainlink and RedStone."}
              </span>
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" onClick={usdcPreset} disabled={busy !== null} testId="usdc-preset">
                  EUR -&gt; USDC demo
                </Button>
                <Button variant="ghost" onClick={xlmPreset} disabled={busy !== null} testId="xlm-preset">
                  EUR -&gt; XLM demo
                </Button>
              </div>
            </div>
          )}
          {!doc && (
            <Field label="Reference">
              <input className={inputClass} value={reference} maxLength={64} onChange={(e) => setReference(e.target.value)} />
            </Field>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            {!doc && (
              <Field label="Invoice currency">
                <Segmented value={currency} onChange={(c) => {
                    setCurrency(c);
                    if (c === "USD" && pay === "EURC") setPay("USDC");
                  }} options={[{ value: "EUR", label: "EUR" }, { value: "USD", label: "USD" }]} />
              </Field>
            )}
            <Field
              label="Settlement asset"
              hint={
                pay === "USDC"
                  ? plain
                    ? "The demo payer is topped up with real test-network USDC automatically (up to 25 USDC)."
                    : "fund-demo tops the demo payer up with Testnet USDC: sponsor buys it on the SDEX (XLM -> USDC, bounded sendMax, up to 25 USDC) and sends it by SAC transfer."
                  : pay === "EURC"
                    ? "One euro is one EURC: no exchange rate, no slippage. The demo payer gets up to 10 test EURC."
                    : undefined
              }
            >
              <Segmented value={pay} onChange={setPay} testIdPrefix="pay" options={payOptions(currency)} />
            </Field>
            {otherToken && (
              <label className="flex items-start gap-2 text-[13px] sm:col-span-2">
                <input type="checkbox" className="mt-1" checked={either} onChange={(e) => setEither(e.target.checked)} data-testid="accept-either" />
                <span>
                  Let the client pay in {otherToken} too
                  <span className="block text-[12px] text-ink-faint">They choose on the payment page. You are paid in the one they pick.</span>
                </span>
              </label>
            )}
            {!doc && (
              <Field label={`Amount (${currency})`}>
                <input className={inputClass} value={amount} inputMode="decimal" onChange={(e) => setAmount(e.target.value.trim())} />
              </Field>
            )}
            <Field
              label={plain ? "Largest rate change (%)" : "Slippage guard (bps)"}
              hint={plain ? "If the exchange rate moves more than this, the client is asked again before paying." : "Rejects funding if live FX moves more than this since creation."}
            >
              <input
                className={inputClass}
                type="number"
                min={0}
                max={1000 / unit}
                step="any"
                value={slippage / unit}
                onChange={(e) => setSlippage(Math.max(0, Math.min(1000, Math.round(Number(e.target.value) * unit))))}
              />
            </Field>
          </div>

          {!doc && <DateTermsFields early={early} due={due} onEarly={setEarly} onDue={setDue} problem={datesProblem} />}

          <div>
            <p className="mb-2 text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Milestones</p>
            <div className="space-y-2">
              {milestones.map((m, i) => (
                <div key={i} className="flex gap-2">
                  <input
                    className={`${inputBase} min-w-0 flex-1`}
                    value={m.label}
                    maxLength={64}
                    aria-label={`Name of milestone ${i + 1}`}
                    onChange={(e) => setMilestones(milestones.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))}
                  />
                  <input
                    className={`${inputBase} w-24 shrink-0 text-right`}
                    type="number"
                    step="any"
                    aria-label={`Milestone ${i + 1} share in ${plain ? "percent" : "basis points"}`}
                    value={m.bps / unit}
                    onChange={(e) => setMilestones(milestones.map((x, j) => (j === i ? { ...x, bps: Math.round(Number(e.target.value) * unit) } : x)))}
                  />
                  {plain && <span className="self-center text-[13px] text-ink-faint">%</span>}
                </div>
              ))}
            </div>
            <div className="mt-2 flex items-center justify-between">
              <span className={`text-[12px] ${msError ? "text-brick" : "text-ink-faint"}`}>{plain ? (msError ? "The shares must add up to 100%" : "Adds up to 100%") : (msError ?? "Sums to 10,000 bps")}</span>
              <div className="flex gap-1">
                <Button variant="ghost" disabled={milestones.length >= 5} onClick={() => setMilestones([...milestones, { label: `Milestone ${milestones.length + 1}`, bps: 0 }])}>
                  Add
                </Button>
                <Button variant="ghost" disabled={milestones.length <= 1} onClick={() => setMilestones(milestones.slice(0, -1))}>
                  Remove
                </Button>
              </div>
            </div>
          </div>

          <div>
            <p className="mb-2 text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Automatic split on release</p>
            {splits && <SplitEditor rows={splits} onChange={setSplits} own={own} />}
            <span className={`mt-1 block text-[12px] ${spError && spError !== "loading" ? "text-brick" : "text-ink-faint"}`}>
              {spError === "loading" ? "Loading recipients" : (spError ?? (typedSplits || own ? "The contract pays these addresses and nobody else." : "These three are the demo studio's accounts. Put your own Stellar address in to get paid yourself."))}
            </span>
          </div>

          <Field
            label="If the client says something is wrong"
            hint={
              arbiter === null
                ? `You two can agree on any split.${demoStudio ? " The demo studio also has a test arbiter you can play." : " Nobody else can decide, not even this service."}`
                : "You two can agree on any split, or this address decides. Not this service. It is fixed for the life of the invoice, and your client sees it before paying."
            }
          >
            <Segmented
              value={arbiter === null ? "both" : "own"}
              onChange={(v) => setArbiter(v === "own" ? "" : null)}
              testIdPrefix="arbiter"
              options={[
                { value: "both", label: "We settle it ourselves" },
                { value: "own", label: "Someone we both know" },
              ]}
            />
            {arbiter !== null && (
              <input className={`${inputClass} mt-2`} value={arbiter} onChange={(e) => setArbiter(e.target.value)} placeholder="Their Stellar address, G... or C..." aria-label="Address of the arbiter" data-testid="arbiter-address" />
            )}
            {arbiterProblem && <span className="mt-1 block text-[12px] text-brick">{arbiterProblem}</span>}
            <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[13px]" data-testid="undecided-terms">
              <span>Not settled after</span>
              <input
                className={`${inputBase} w-16 text-right`}
                type="number"
                min={1}
                max={30}
                value={decisionDays}
                onChange={(e) => setDecisionDays(Math.max(1, Math.min(30, Math.round(Number(e.target.value)) || 1)))}
                aria-label="Days to settle a dispute"
                data-testid="decision-days"
              />
              <span>days: the contract gives you</span>
              <input
                className={`${inputBase} w-20 text-right`}
                type="number"
                min={0}
                max={100}
                value={undecided / 100}
                onChange={(e) => setUndecided(Math.max(0, Math.min(10_000, Math.round(Number(e.target.value) * 100) || 0)))}
                aria-label="Your part in percent when nothing is settled"
                data-testid="undecided-share"
              />
              <span>% and the client the rest.</span>
            </div>
          </Field>

          <Field label={plain ? "Who pays" : "Payer"}>
            <Segmented
              value={payerMode}
              onChange={setPayerMode}
              options={
                wallet
                  ? [
                      { value: "demo", label: plain ? "A demo client" : "Demo payer passkey" },
                      { value: "wallet", label: plain ? "Me, with my own passkey" : "My passkey wallet" },
                    ]
                  : [{ value: "demo", label: plain ? "A demo client" : "Demo payer passkey" }]
              }
            />
          </Field>

          <Field label="Tell my server (optional)" hint="A signed message for every step: paid, milestone released, refunded. Left empty, the demo studio's server on the payment page gets them.">
            <input className={inputClass} type="url" value={webhookUrl} maxLength={500} placeholder="https://your-studio.example/webhooks" onChange={(e) => setWebhookUrl(e.target.value)} data-testid="webhook-url" />
          </Field>

          {overDemoCap && (
            <p className="text-[12px] text-ochre" data-testid="demo-cap-note">
              The demo payer only funds invoices up to 50 EUR (55 USD). Lower the amount, or choose your own passkey as payer and fund it yourself.
            </p>
          )}
          {overUsdcCap && !overDemoCap && (
            <p className="text-[12px] text-ochre" data-testid="usdc-cap-note">
              The live demo funds at most 25 USDC per invoice; lower the amount to pay it with the demo payer.
            </p>
          )}
          <ErrorNote error={error} />
          {wallet ? (
            <div className="space-y-2" data-testid="issue-options">
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="cobalt"
                  onClick={createWithPasskey}
                  busy={busy === "create-passkey"}
                  disabled={!!msError || !!spError || !!arbiterProblem || !!datesProblem || !quote || busy !== null}
                  testId="create-invoice-passkey"
                >
                  Issue with my Passkey (On-Chain Seller Identity, 0 XLM Fee)
                </Button>
                <Button variant="secondary" onClick={create} busy={busy === "create"} disabled={!!msError || !!spError || !!arbiterProblem || !!datesProblem || !quote || busy !== null} testId="create-invoice">
                  Quick demo: issue via relayer
                </Button>
              </div>
              <p className="text-[12px] text-ink-faint" data-testid="seller-identity-note">
                {plain
                  ? "Your passkey account becomes the invoice's seller on-chain, so only your passkey can cancel it. The quick demo option issues it from Paidmark's demo relayer instead and gives you a cancel code."
                  : `create_invoice(creator = ${wallet.meta.accountAddress.slice(0, 6)}...${wallet.meta.accountAddress.slice(-4)}): creator.require_auth() runs your account's WebAuthn __check_auth, fee-bumped by the sponsor. The relayer option uses the API channel as creator and returns an HMAC cancelCode.`}
              </p>
              <SellerSiteSetup account={wallet.meta.accountAddress} />
            </div>
          ) : (
            <div className="space-y-2">
              <Button onClick={create} busy={busy === "create"} disabled={!!msError || !!spError || !!arbiterProblem || !!datesProblem || !quote || busy !== null} testId="create-invoice">
                Create Invoice on Testnet
              </Button>
              <p className="text-[12px] text-ink-faint" data-testid="seller-identity-note">
                {plain
                  ? "Issued from Paidmark's demo relayer, no setup needed. Create a passkey in tab 1 to issue invoices as your own on-chain seller identity."
                  : "Creator: the demo relayer (API channel account, HMAC cancelCode). Deploy a passkey in tab 1 to sign create_invoice as your own C... creator."}
              </p>
            </div>
          )}
        </div>
      </Card>

      <div className="space-y-6">
        <Card>
          <CardHeader title={copy.quoteTitle} subtitle={copy.quoteSubtitle} />
          <div className="p-5" data-testid="quote-box">
            {quote ? (
              <>
                <p className="num text-[28px] font-bold tracking-tight">
                  {fromE7(quote.pay_amount_stroops, 4)} <span className="text-[16px] text-ink-soft">{pay}</span>
                </p>
                <p className="num text-[13px] text-ink-faint">
                  for {fromE7(amountE7, 2)} {currency} ({usd(quote.invoice_usd_e7, 2)})
                </p>
                <div className="mt-3 divide-y divide-line">
                  <KV k={`Rate (${pay} per ${currency})`} v={fromE7(quote.fx_rate_e7, 7)} />
                  {pay !== "EURC" && <KV k={`${currency === "EUR" ? "EUR/USD (fiat feed)" : "USDC"} price`} v={usd(quote.invoice_price_e7)} />}
                  {pay !== "EURC" && <KV k={`${pay} price`} v={usd(quote.pay_usd_e7)} />}
                  <KV k={pay === "EURC" ? "Ledger time" : "Oracle timestamp"} v={new Date(Number(quote.oracle_timestamp) * 1000).toISOString().replace("T", " ").slice(0, 19) + " UTC"} />
                  {!plain && <KV k="Simulation CPU" v={cpu(quote.cpuInstructions)} />}
                </div>
              </>
            ) : (
              <p className="text-[13px] text-ink-faint">{quoteError ?? "Fetching live quote..."}</p>
            )}
          </div>
        </Card>

        {created && (
          <Card className="border-ink/20">
            <CardHeader
              title={`Checkout: invoice #${created.invoiceId}`}
              subtitle={created.reference}
              right={<Badge tone="forest">No memo required</Badge>}
            />
            <div className="p-5" data-testid="checkout-card">
              <div className="flex flex-wrap gap-5">
                <div className="rounded-lg border border-line p-2">
                  <Qr value={payLink(created.invoiceId, created.creator)} size={148} label={`QR code of the payment page of invoice #${created.invoiceId}`} />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="mb-3 text-[13px] text-ink-soft">Your client scans this code or opens the pay link. That page offers every way to pay.</p>
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">{copy.depositLabel}</p>
                  <p className="mono mt-1 text-[12px] break-anywhere" data-testid="muxed-address">
                    {created.muxedAddress}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <CopyButton text={created.muxedAddress} />
                    {localW === created.muxedAddress && <Badge tone="cobalt">Verified in browser</Badge>}
                  </div>
                  <div className="mt-3 divide-y divide-line">
                    <KV k="Amount due" v={`${fromE7(created.quote.pay_amount_stroops, 4)} ${created.pay}`} />
                    <KV k="Invoice" v={`${created.amount} ${created.currency}`} />
                    <KV k="Created in tx" v={<TxLink hash={created.txHash} />} />
                    <KV
                      k={plain ? "Issued by" : "On-chain creator"}
                      v={
                        <span className="inline-flex flex-wrap items-center gap-2" data-testid="created-seller">
                          <Badge tone={created.issuedBy === "passkey" ? "cobalt" : "muted"}>
                            {created.issuedBy === "passkey" ? "Your passkey smart account" : "Demo relayer (quick demo)"}
                          </Badge>
                          {created.creator && <AddressLink address={created.creator} />}
                        </span>
                      }
                    />
                    {created.webhook && created.webhook.endpoint !== DEMO_STUDIO && (
                      <KV
                        k={`Signing secret for ${created.webhook.endpoint} (shown once)`}
                        v={
                          <span className="inline-flex flex-wrap items-center gap-2" data-testid="webhook-secret">
                            <span className="num break-all font-mono text-[12px]">{created.webhook.signingSecret}</span>
                            <CopyButton text={created.webhook.signingSecret} />
                          </span>
                        }
                      />
                    )}
                    {created.cancelCode && (
                      <KV
                        k={plain ? "Cancel code (saved in this browser)" : "cancelCode (localStorage)"}
                        v={
                          <span className="inline-flex flex-wrap items-center gap-2" data-testid="cancel-code">
                            <span className="num break-all font-mono text-[12px]">{created.cancelCode}</span>
                            <CopyButton text={created.cancelCode} />
                          </span>
                        }
                      />
                    )}
                  </div>
                </div>
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                {created.payerMode === "demo" ? (
                  <Button variant="forest" onClick={payDemo} busy={busy === "pay"} disabled={!!funded} testId="pay-demo">
                    Pay Gaslessly on Testnet (Demo Payer)
                  </Button>
                ) : (
                  <Button variant="cobalt" onClick={payWithWallet} busy={busy === "pay"} disabled={!!funded} testId="pay-wallet">
                    Pay with my Passkey (Gasless)
                  </Button>
                )}
                <Button variant="secondary" onClick={() => openInvoice(created.invoiceId)}>
                  Open in escrow
                </Button>
                <PayLinkButtons invoiceId={created.invoiceId} link={payLink(created.invoiceId, created.creator)} />
              </div>
              <ErrorNote error={payError} />
              {funded && (
                <div className="mt-4 rounded-lg border border-forest/25 bg-forest-wash p-3 text-[13px]" data-testid="funded-result">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="forest">FUNDED</Badge>
                    <span className="num">{fromE7(funded.fundedStroops, 4)} {funded.pay} locked in escrow</span>
                  </div>
                  <div className="mt-2 divide-y divide-forest/15">
                    <KV k="Funding tx" v={<TxLink hash={funded.tx.txHash} />} />
                    {funded.topUpTxHash && (
                      <KV k={funded.pay === "XLM" ? "Testnet XLM top-up" : plain ? `Test ${funded.pay} sent to the payer` : `Testnet ${funded.pay} top-up (SAC transfer)`} v={<TxLink hash={funded.topUpTxHash} />} />
                    )}
                    <KV k="Passkey __check_auth CPU" v={cpu(funded.tx.checkAuthCpuInstructions)} />
                    <KV k="Fee paid by payer" v={<span className="font-semibold text-forest">0 XLM (fee bump)</span>} />
                  </div>
                </div>
              )}
            </div>
          </Card>
        )}
      </div>
    </div>
  );
}
