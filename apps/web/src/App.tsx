import { useCallback, useEffect, useRef, useState } from "react";
import { parseInvoiceParam } from "@waybill/sdk/browser";
import { api, type AppState } from "./api";
import { ClientCheckout } from "./ClientCheckout";
import { ReceiptView } from "./ReceiptView";
import { StatsView } from "./StatsView";
import { Brand, HeaderBar, LiveStatsLink, ModeToggle, PAGE_PAD, TelegramLink } from "./components/Header";
import { LiveCheckoutBanner } from "./components/Rails";
import { SelfTest } from "./components/SelfTest";
import { Telemetry } from "./components/Telemetry";
import { EscrowTab } from "./tabs/EscrowTab";
import { InvoiceTab } from "./tabs/InvoiceTab";
import { PasskeyTab } from "./tabs/PasskeyTab";
import { ProofsTab } from "./tabs/ProofsTab";
import { useMode } from "./mode";
import { initTelegramMiniApp } from "./telegramWebApp";
import { loadWallet, type WalletRecord } from "./wallet";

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
  const { copy } = useMode();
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

  const openInvoice = (id: number) => {
    setSelectedInvoice(id);
    setTab("escrow");
  };

  // Standalone views: `/?view=stats`, `/?receipt=<id>` and the client checkout `/?invoice=<id>`.
  const search = window.location.search;
  if (new URLSearchParams(search).get("view") === "stats") return <StatsView />;
  const receiptId = parseInvoiceParam(search, "receipt");
  if (receiptId !== null) return <ReceiptView invoiceId={receiptId} state={state} />;
  const checkoutId = parseInvoiceParam(search);
  if (checkoutId !== null) return <ClientCheckout invoiceId={checkoutId} state={state} wallet={wallet} onWallet={setWallet} />;

  return (
    <div className="min-h-screen">
      <HeaderBar
        width="max-w-[1200px]"
        brand={<Brand tagline={copy.headerTagline} size={26} />}
        aside={<span className="whitespace-nowrap rounded-full border border-ochre/25 bg-ochre-wash px-2.5 py-1 font-semibold text-ochre">{copy.testnetBadge}</span>}
      >
        <ModeToggle />
        <LiveStatsLink />
        <TelegramLink />
        <span className="whitespace-nowrap rounded-full border border-cobalt/25 bg-cobalt-wash px-2.5 py-1 font-semibold text-cobalt">{copy.networkBadge}</span>
      </HeaderBar>

      <Telemetry state={state} error={stateError} />

      <main className={`mx-auto max-w-[1200px] ${PAGE_PAD} pb-16`}>
        <section className="pt-10 pb-6" data-tg-hero>
          <p className="text-[12px] font-semibold uppercase tracking-[0.14em] text-cobalt">{copy.eyebrow}</p>
          <h1 className="mt-2 max-w-[880px] text-[28px] leading-[1.15] font-bold tracking-tight text-ink sm:text-[38px] sm:leading-[1.12]" data-testid="hero-title">
            {copy.heroTitle}
          </h1>
          <p className="mt-3 max-w-[840px] text-[15px] leading-relaxed text-ink-soft" data-testid="hero-subtitle">
            {copy.heroSubtitle}
          </p>
          <p className="mt-2 text-[13px] text-ink-faint">{copy.heroNote}</p>
        </section>

        <LiveCheckoutBanner state={state} onOpenEscrow={openInvoice} />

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
              {copy.tabs[id]}
            </button>
          ))}
        </nav>

        <div className="pt-6">
          {tab === "passkey" && <PasskeyTab wallet={wallet} onWallet={setWallet} onDone={refresh} />}
          {tab === "invoice" && <InvoiceTab state={state} wallet={wallet} onCreated={refresh} openInvoice={openInvoice} openPasskeyTab={() => setTab("passkey")} />}
          {tab === "escrow" && (
            <EscrowTab state={state} wallet={wallet} selected={selectedInvoice} onSelect={setSelectedInvoice} onChanged={refresh} />
          )}
          {tab === "proofs" && <ProofsTab state={state} />}
        </div>
      </main>

      <footer className="border-t border-line bg-white">
        <div className={`mx-auto flex max-w-[1200px] flex-wrap items-center justify-between gap-2 ${PAGE_PAD} py-5 text-[12px] text-ink-faint`}>
          <span>Waybill runs on Stellar Testnet. Testnet assets have no monetary value.</span>
          <span>MIT licensed</span>
        </div>
      </footer>
    </div>
  );
}
