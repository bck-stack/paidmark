import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { parseInvoiceParam } from "@paidmark/sdk/browser";
import { api, type AppState } from "./api";
import { ClientCheckout } from "./ClientCheckout";
import { WorkView } from "./WorkView";
import { Brand, HeaderBar, LiveStatsLink, ModeToggle, PAGE_PAD, TelegramLink } from "./components/Header";
import { NewInvoiceLinks } from "./components/Rails";
import { CopyButton } from "./components/ui";
import { RecoveryAlarm } from "./components/RecoveryAlarm";
import { SelfTest } from "./components/SelfTest";
import { Telemetry } from "./components/Telemetry";
import { PasskeyTab } from "./tabs/PasskeyTab";
import { useKeyKeeper } from "./keyKeeper";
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
  useKeyKeeper();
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

  const selectTab = useCallback((id: TabId) => {
    setTab(id);
    const params = new URLSearchParams(window.location.search);
    if (params.get("tab") !== id) {
      params.set("tab", id);
      const next = `${window.location.pathname}?${params.toString()}${window.location.hash}`;
      window.history.pushState(null, "", next);
    }
  }, []);

  useEffect(() => {
    const onPop = () => setTab(initialTab(window.location.search));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const showTab = (id: TabId) => {
    selectTab(id);
    document.querySelector('[data-testid="tab-bar"]')?.scrollIntoView({ behavior: "smooth" });
  };
  const openInvoice = (id: number) => {
    setSelectedInvoice(id);
    showTab("escrow");
  };

  // `/` is the locked work, `/?tab=<section>` the studio. Standalone views: `/?view=work`, `/?view=stats`, `/?view=check`, `/?view=recover`, `/?view=income`, `/?view=proof&id=<n>`, `/?receipt=<id>` and the client checkout `/?invoice=<id>`.
  const search = window.location.search;
  const tabLinked = new URLSearchParams(search).has("tab");
  const view = new URLSearchParams(search).get("view");
  const standalone = () => {
    if (view === "stats") return <StatsView />;
    if (view === "recover") return <RecoverView wallet={wallet} onWallet={setWallet} />;
    if (view === "work") return <WorkView onWallet={setWallet} below={<BelowTheWork state={state} wallet={wallet} />} />;
    if (view === "income") {
      return <IncomeView key={wallet?.meta.accountAddress ?? "none"} wallet={wallet} />;
    }
    if (view === "proof") return <ProofView id={parseInvoiceParam(search, "id")} />;
    if (view === "check") return <CheckView state={state} error={stateError} />;
    const receiptId = parseInvoiceParam(search, "receipt");
    if (receiptId !== null) return <ReceiptView invoiceId={receiptId} state={state} />;
    const checkoutId = parseInvoiceParam(search);
    if (checkoutId !== null) return <ClientCheckout invoiceId={checkoutId} state={state} wallet={wallet} onWallet={setWallet} />;

    if (!tabLinked) return <WorkView front onWallet={setWallet} below={<BelowTheWork state={state} wallet={wallet} />} />;
    return null;
  };
  const page = standalone();
  if (page) {
    return (
      <>
        <RecoveryAlarm wallet={wallet} />
        {page}
      </>
    );
  }

  return (
    <div className="min-h-screen">
      <RecoveryAlarm wallet={wallet} />
      <HeaderBar width="max-w-[1200px]" brand={<Brand size={28} href={withMode("/", mode)} />} aside={<ModeToggle />} actionsOnPhone={false}>
        <span className="whitespace-nowrap rounded-full border border-line px-2.5 py-1 text-ink-soft">{copy.testnetBadge}</span>
        <LiveStatsLink />
      </HeaderBar>

      <main className={`mx-auto max-w-[1200px] ${PAGE_PAD} pt-6 pb-16`}>
        <h1 className="mb-5 text-[26px] font-bold tracking-tight">Studio</h1>
        {mode === "technical" && <SelfTest />}

        {/* Mobile: 2 x 2 grid of tab cards. From 768 px: one underlined row. No overflow
            container at any width, so the browser never draws a scrollbar on the bar. */}
        <nav
          className="mt-6 grid grid-cols-2 gap-2 overflow-visible md:flex md:flex-nowrap md:gap-1 md:shadow-[inset_0_-1px_0_var(--color-line)]"
          aria-label="Sections"
          data-testid="tab-bar"
        >
          {TABS.map((id) => (
            <button
              key={id}
              type="button"
              data-testid={`tab-${id}`}
              aria-current={tab === id ? "page" : undefined}
              onClick={() => selectTab(id)}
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
          <Suspense fallback={<TabSkeleton />}>
          {tab === "passkey" && <PasskeyTab wallet={wallet} onWallet={setWallet} onDone={refresh} />}
          {tab === "invoice" && <InvoiceTab state={state} wallet={wallet} onCreated={(id) => {
                if (id !== undefined) setSelectedInvoice(id);
                refresh();
              }} openInvoice={openInvoice} openPasskeyTab={() => selectTab("passkey")} />}
          {tab === "escrow" && (
            <EscrowTab state={state} wallet={wallet} selected={selectedInvoice} onSelect={setSelectedInvoice} onChanged={refresh} />
          )}
          {tab === "proofs" && (
            <div className="space-y-6">
              {mode === "plain" && <SelfTest />}
              <ProofsTab state={state} />
            </div>
          )}
          </Suspense>
        </div>
      </main>

      <Telemetry state={state} error={stateError} />
      <Footer />
    </div>
  );
}

function TabSkeleton() {
  return (
    <div className="min-h-[60vh] space-y-4 rounded-xl border border-line bg-white p-6" data-testid="tab-loading" role="status" aria-live="polite">
      <div className="h-5 w-48 animate-pulse rounded bg-paper" />
      <div className="h-4 w-80 max-w-full animate-pulse rounded bg-paper" />
      <div className="grid gap-4 pt-2 lg:grid-cols-2">
        <div className="h-40 animate-pulse rounded-lg border border-line bg-paper/70" />
        <div className="h-40 animate-pulse rounded-lg border border-line bg-paper/70" />
      </div>
      <p className="text-[12px] text-ink-faint">Loading section...</p>
    </div>
  );
}

function Footer() {
  const { mode } = useMode();
  return (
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
  );
}

const TRY_COMMAND = `npx -y ${window.location.origin}/paidmark.tgz try`;

/** What stands below the locked work on the first page: one's own invoice, what the contract does, and where to look further. */
function BelowTheWork({ state, wallet }: { state: AppState | null; wallet: WalletRecord | null }) {
  const { copy, mode } = useMode();
  return (
    <>
      <section className="mt-10 grid items-start gap-x-14 gap-y-8 lg:grid-cols-2" data-testid="hero-points">
        <dl className="space-y-3 text-[15px] leading-relaxed text-ink-soft">
          {copy.heroPoints.map(([title, text]) => (
            <div key={title}>
              <dt className="inline font-semibold text-ink">{title}</dt> <dd className="inline">{text}</dd>
            </div>
          ))}
        </dl>
        <div>
          <p className="border-l-2 border-ochre pl-3 text-[15px] leading-relaxed text-ink-soft" data-testid="hero-late">
            In a 2025 survey, 48% of Dutch freelancers had clients who paid late.{" "}
            <a href={LATE_PAYMENT_SOURCE} target="_blank" rel="noreferrer" className="whitespace-nowrap text-ink-faint underline underline-offset-2 hover:text-ink">
              Knab, 600 answers
            </a>
          </p>
          <a href={withMode("/?tab=invoice", mode)} className="mt-6 inline-block rounded-xl border border-line bg-white px-5 py-3 text-[15px] font-semibold text-ink hover:border-ink" data-testid="hero-bill">
            Bill a client of your own
          </a>
          <NewInvoiceLinks state={state} wallet={wallet} />
          <div className="mt-6 text-[14px]" data-testid="terminal-line">
            <p className="text-ink-soft">Or sell a file from your terminal, and cheat from both sides. About a minute, no account:</p>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <code className="mono min-w-0 break-all rounded-lg border border-line bg-white px-3 py-2 text-[12px]">{TRY_COMMAND}</code>
              <CopyButton text={TRY_COMMAND} />
            </div>
          </div>
        </div>
      </section>
      <div className="mt-12">
        <Footer />
      </div>
    </>
  );
}
