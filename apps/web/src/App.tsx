import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { parseInvoiceParam } from "@paidmark/sdk/browser";
import { api, type AppState } from "./api";
import { ClientCheckout } from "./ClientCheckout";
import { WorkView } from "./WorkView";
import { Brand, HeaderBar, LiveStatsLink, ModeToggle, PAGE_PAD, TelegramLink } from "./components/Header";
import { LiveCheckoutBanner } from "./components/Rails";
import { SelfTest } from "./components/SelfTest";
import { Telemetry } from "./components/Telemetry";
import { PasskeyTab } from "./tabs/PasskeyTab";
import { useMode, withMode } from "./mode";
import { initTelegramMiniApp, isTelegramMiniApp } from "./telegramWebApp";
import { loadWallet, type WalletRecord } from "./wallet";

/** A survey of 600 self-employed people by the bank Knab. */
const LATE_PAYMENT_SOURCE = "https://nltimes.nl/2025/10/26/nearly-fifth-freelancers-face-financial-problems-due-late-payments";

// The first screen, the locked work and the payment page load at once; everything else when it is opened.
const CheckView = lazy(() => import("./CheckView").then((m) => ({ default: m.CheckView })));
const ProofView = lazy(() => import("./ProofView").then((m) => ({ default: m.ProofView })));
const ReceiptView = lazy(() => import("./ReceiptView").then((m) => ({ default: m.ReceiptView })));
const RecoverView = lazy(() => import("./RecoverView").then((m) => ({ default: m.RecoverView })));
const StatsView = lazy(() => import("./StatsView").then((m) => ({ default: m.StatsView })));
const escrowTab = () => import("./tabs/EscrowTab").then((m) => ({ default: m.EscrowTab }));
const invoiceTab = () => import("./tabs/InvoiceTab").then((m) => ({ default: m.InvoiceTab }));
const proofsTab = () => import("./tabs/ProofsTab").then((m) => ({ default: m.ProofsTab }));
const EscrowTab = lazy(escrowTab);
const InvoiceTab = lazy(invoiceTab);
const ProofsTab = lazy(proofsTab);
const IncomeView = lazy(() => import("./IncomeView").then((m) => ({ default: m.IncomeView })));

const TABS = ["passkey", "invoice", "escrow", "proofs"] as const;

type TabId = (typeof TABS)[number];

/** `?tab=passkey|invoice|escrow|audit` (`proofs` also accepted) picks the first tab. */
const TAB_ALIASES: Record<string, TabId> = { passkey: "passkey", invoice: "invoice", escrow: "escrow", audit: "proofs", proofs: "proofs" };

function initialTab(search: string): TabId {
  return TAB_ALIASES[new URLSearchParams(search).get("tab")?.toLowerCase() ?? ""] ?? "passkey";
}

// Runs once, before the first render, so the header already knows it is inside Telegram.
initTelegramMiniApp();

export function App() {
  return (
    <Suspense>
      <Page />
    </Suspense>
  );
}

function Page() {
  const { copy, mode } = useMode();
  const [state, setState] = useState<AppState | null>(null);
  const [stateError, setStateError] = useState<string | null>(null);
  const [tab, setTab] = useState<TabId>(() => initialTab(window.location.search));
  const [wallet, setWallet] = useState<WalletRecord | null>(null);
  const [selectedInvoice, setSelectedInvoice] = useState<number | null>(null);

  const latestRequest = useRef(0);
  const refresh = useCallback(async () => {
    // Polling and post-action refreshes can overlap; only the newest response wins.
    const id = ++latestRequest.current;
    try {
      const next = await api.state();
      if (id !== latestRequest.current) return;
      setState(next);
      setStateError(null);
    } catch (e) {
      if (id !== latestRequest.current) return;
      setStateError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
    void loadWallet().then(setWallet);
    const t = setInterval(() => void refresh(), 15_000);
    return () => clearInterval(t);
  }, [refresh]);

  // The other tabs arrive while the visitor reads, so a click opens them at once, also when a new
  // version went live in between. One that fails here is asked for again when its tab is opened.
  useEffect(() => {
    if (/[?&](view|invoice|receipt)=/.test(window.location.search)) return;
    const t = setTimeout(() => void Promise.allSettled([invoiceTab(), escrowTab(), proofsTab()]), 3_000);
    return () => clearTimeout(t);
  }, []);

  const showTab = (id: TabId) => {
    setTab(id);
    document.querySelector('[data-testid="tab-bar"]')?.scrollIntoView({ behavior: "smooth" });
  };
  const openInvoice = (id: number) => {
    setSelectedInvoice(id);
    showTab("escrow");
  };

  // A `?tab=` link means that section, which sits below the first screen.
  const tabLinked = new URLSearchParams(window.location.search).has("tab");
  useEffect(() => {
    if (tabLinked) document.querySelector('[data-testid="tab-bar"]')?.scrollIntoView();
  }, [tabLinked]);

  // Standalone views: `/?view=work`, `/?view=stats`, `/?view=check`, `/?view=recover`, `/?view=income`, `/?view=proof&id=<n>`, `/?receipt=<id>` and the client checkout `/?invoice=<id>`.
  const search = window.location.search;
  const view = new URLSearchParams(search).get("view");
  if (view === "stats") return <StatsView />;
  if (view === "recover") return <RecoverView wallet={wallet} onWallet={setWallet} />;
  if (view === "work") return <WorkView onWallet={setWallet} />;
  if (view === "income") {
    return <IncomeView key={wallet?.meta.accountAddress ?? "none"} wallet={wallet} />;
  }
  if (view === "proof") return <ProofView id={parseInvoiceParam(search, "id")} />;
  if (view === "check") return <CheckView state={state} error={stateError} />;
  const receiptId = parseInvoiceParam(search, "receipt");
  if (receiptId !== null) return <ReceiptView invoiceId={receiptId} state={state} />;
  const checkoutId = parseInvoiceParam(search);
  if (checkoutId !== null) return <ClientCheckout invoiceId={checkoutId} state={state} wallet={wallet} onWallet={setWallet} />;

  return (
    <div className="min-h-screen">
      <HeaderBar
        width="max-w-[1200px]"
        brand={<Brand size={28} />}
        aside={<ModeToggle />}
        actionsOnPhone={false}
      >
        <span className="whitespace-nowrap rounded-full border border-line px-2.5 py-1 text-ink-soft">{copy.testnetBadge}</span>
        <LiveStatsLink />
      </HeaderBar>

      <main className={`mx-auto max-w-[1200px] ${PAGE_PAD} pb-16`}>
        <section className="grid items-start gap-x-14 gap-y-6 pt-8 pb-10 sm:pt-14 lg:grid-cols-[minmax(0,6fr)_minmax(0,5fr)] lg:grid-rows-[auto_1fr]" data-tg-hero>
          <div className="min-w-0 lg:pt-8">
            <h1 className="text-[40px] leading-[1.05] font-bold tracking-tight text-balance text-ink sm:text-[60px]" data-testid="hero-title">
              {copy.heroTitle.split(/(?<=\.) /).map((sentence) => (
                <span key={sentence} className="block">
                  {sentence}{" "}
                </span>
              ))}
            </h1>
            <p className="mt-5 max-w-[540px] text-[17px] leading-relaxed text-ink-soft sm:text-[19px]" data-testid="hero-subtitle">
              {copy.heroSubtitle}
            </p>
            <p className="mt-4 max-w-[540px] border-l-2 border-ochre pl-3 text-[15px] leading-relaxed text-ink-soft" data-testid="hero-late">
              In a 2025 survey, 48% of Dutch freelancers had clients who paid late.{" "}
              <a href={LATE_PAYMENT_SOURCE} target="_blank" rel="noreferrer" className="whitespace-nowrap text-ink-faint underline underline-offset-2 hover:text-ink">
                Knab, 600 answers
              </a>
            </p>
          </div>
          {/* On a phone the invoice comes right after the promise; from 1024 px it stands beside both text blocks. */}
          <div className="min-w-0 lg:col-start-2 lg:row-span-2 lg:row-start-1">
            <LiveCheckoutBanner state={state} wallet={wallet} onOpenEscrow={openInvoice} />
          </div>
          <div className="min-w-0">
            <button
              type="button"
              onClick={() => showTab("invoice")}
              className="rounded-xl border border-line bg-white px-5 py-3 text-[15px] font-semibold text-ink hover:border-ink"
              data-testid="hero-bill"
            >
              Bill a client of your own
            </button>
            <dl className="mt-8 max-w-[540px] space-y-3 border-t border-line pt-5 text-[15px] leading-relaxed text-ink-soft" data-testid="hero-points">
              {copy.heroPoints.map(([title, text]) => (
                <div key={title}>
                  <dt className="inline font-semibold text-ink">{title}</dt> <dd className="inline">{text}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        <SelfTest />

        {/* Mobile: 2 x 2 grid of tab cards. From 768 px: one underlined row. No overflow
            container at any width, so the browser never draws a scrollbar on the bar. */}
        <nav
          className="mt-8 grid grid-cols-2 gap-2 overflow-visible md:flex md:flex-nowrap md:gap-1 md:shadow-[inset_0_-1px_0_var(--color-line)]"
          aria-label="Sections"
          data-testid="tab-bar"
        >
          {TABS.map((id) => (
            <button
              key={id}
              type="button"
              data-testid={`tab-${id}`}
              aria-current={tab === id ? "page" : undefined}
              onClick={() => setTab(id)}
              className={`min-w-0 rounded-lg border px-3 py-2.5 text-left text-[13px] leading-snug font-semibold transition md:shrink-0 md:rounded-none md:border-0 md:border-b-2 md:bg-transparent md:px-4 md:py-3 md:text-[14px] md:whitespace-nowrap ${
                tab === id
                  ? "border-ink bg-white text-ink"
                  : "border-line bg-white/60 text-ink-faint hover:text-ink md:border-transparent"
              }`}
            >
              {id === "passkey" && mode === "plain" && isTelegramMiniApp() ? "1. Open Your Account" : copy.tabs[id]}
            </button>
          ))}
        </nav>

        {/* The tab keeps its height while its code arrives, so the page does not jump. */}
        <div className="min-h-[60vh] pt-6">
          <Suspense>
          {tab === "passkey" && <PasskeyTab wallet={wallet} onWallet={setWallet} onDone={refresh} />}
          {tab === "invoice" && <InvoiceTab state={state} wallet={wallet} onCreated={refresh} openInvoice={openInvoice} openPasskeyTab={() => setTab("passkey")} />}
          {tab === "escrow" && (
            <EscrowTab state={state} wallet={wallet} selected={selectedInvoice} onSelect={setSelectedInvoice} onChanged={refresh} />
          )}
          {tab === "proofs" && <ProofsTab state={state} />}
          </Suspense>
        </div>
      </main>

      <Telemetry state={state} error={stateError} />
      <footer className="border-t border-line bg-white">
        <div className={`mx-auto flex max-w-[1200px] flex-wrap items-center justify-between gap-2 ${PAGE_PAD} py-5 text-[12px] text-ink-faint`}>
          <span>Paidmark runs on Stellar Testnet. Testnet assets have no monetary value.</span>
          <span className="flex flex-wrap items-center gap-3">
            <a href={withMode("/?view=check", mode)} className="font-semibold text-cobalt hover:underline" data-testid="check-link">
              Check it yourself
            </a>
            <a href={withMode("/?view=income", mode)} className="font-semibold text-cobalt hover:underline" data-testid="income-link">
              Prove your income
            </a>
            <a href={withMode("/?view=recover", mode)} className="font-semibold text-cobalt hover:underline" data-testid="recover-link">
              Lost your device?
            </a>
            <LiveStatsLink />
            <TelegramLink />
            MIT licensed
          </span>
        </div>
      </footer>
    </div>
  );
}
