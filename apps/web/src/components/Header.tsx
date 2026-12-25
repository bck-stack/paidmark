import type { ReactNode } from "react";
import { TELEGRAM_BOT_URL } from "../api";
import { useMode, withMode, type Mode } from "../mode";
import { isTelegramMiniApp } from "../telegramWebApp";

/** `Plain | Technical` segmented toggle. */
export function ModeToggle() {
  const { mode, setMode } = useMode();
  const options: { value: Mode; label: string }[] = [
    { value: "plain", label: "Plain" },
    { value: "technical", label: "Technical" },
  ];
  return (
    <div className="inline-flex shrink-0 rounded-lg border border-line bg-paper p-0.5" role="group" aria-label="Explanation style" data-testid="mode-toggle">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={mode === o.value}
          onClick={() => setMode(o.value)}
          data-testid={`view-mode-${o.value}`}
          className={`whitespace-nowrap rounded-md px-2.5 py-1 text-[12px] font-semibold transition ${
            mode === o.value ? "bg-white text-ink shadow-sm" : "text-ink-faint hover:text-ink"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function LiveStatsLink() {
  const { mode, copy } = useMode();
  return (
    <a
      href={withMode("/?view=stats", mode)}
      className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-forest/30 bg-forest-wash px-2.5 py-1 text-[12px] font-semibold text-forest hover:border-forest"
      data-testid="live-stats-link"
    >
      <span className="h-1.5 w-1.5 rounded-full bg-forest" aria-hidden />
      {copy.liveStats}
    </a>
  );
}

/** Header link to the public, read-only Telegram bot. Hidden inside the Mini App, which already runs in the bot. */
export function TelegramLink() {
  if (isTelegramMiniApp()) return null;
  return (
    <a
      href={TELEGRAM_BOT_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Telegram Bot @paidmark_bot (opens in a new tab)"
      title="@paidmark_bot"
      className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-line bg-white px-2.5 py-1 text-[12px] font-semibold text-ink-soft hover:border-cobalt hover:text-cobalt"
      data-testid="telegram-link"
    >
      <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden className="shrink-0 fill-current">
        <path d="M21.9 4.3 18.7 19.4c-.2 1.1-.9 1.3-1.8.8l-4.9-3.6-2.4 2.3c-.3.3-.5.5-1 .5l.4-5 9.1-8.2c.4-.4-.1-.6-.6-.2L6.2 13 1.4 11.5c-1-.3-1-1 .2-1.5L20.5 2.9c.9-.3 1.6.2 1.4 1.4Z" />
      </svg>
      Telegram Bot
    </a>
  );
}

/** Horizontal padding shared by the header bar and the page body below it. */
export const PAGE_PAD = "px-4 sm:px-6";

/**
 * Site header: brand on the left, actions on the right in one 56 px row from
 * 768 px up. Below 768 px the optional `aside` item sits at the right end of
 * the brand row and the actions wrap on the row below, so nothing overlaps or
 * overflows on a phone. CSS `order` moves `aside` back to the end of the
 * action row on desktop, so it is rendered once. `actionsOnPhone={false}`
 * drops the second row on phones; the landing page repeats its links in the footer.
 */
export function HeaderBar({ width, brand, aside, actionsOnPhone = true, children }: { width: string; brand: ReactNode; aside?: ReactNode; actionsOnPhone?: boolean; children: ReactNode }) {
  return (
    <header className="border-b border-line bg-white" data-testid="site-header">
      <div
        className={`mx-auto flex ${width} flex-wrap items-center gap-x-2 gap-y-2 ${PAGE_PAD} py-3 text-[12px] md:h-14 md:flex-nowrap md:py-0`}
      >
        <div className="order-1 flex min-w-0 items-center md:mr-2" data-testid="header-brand">
          {brand}
        </div>
        {aside && (
          <div className="order-2 ml-auto flex shrink-0 items-center md:order-3 md:ml-0" data-testid="header-aside">
            {aside}
          </div>
        )}
        <div
          className={`order-3 ${actionsOnPhone ? "flex" : "hidden md:flex"} w-full min-w-0 flex-wrap items-center gap-2 md:order-2 md:ml-auto md:w-auto md:shrink-0 md:flex-nowrap`}
          data-testid="header-actions"
        >
          {children}
        </div>
      </div>
    </header>
  );
}

/** Logo, name and (from 768 px) the tagline. */
export function Brand({ href, tagline, size = 24 }: { href?: string; tagline?: string; size?: number }) {
  const inner = (
    <>
      <img src="/favicon.svg" alt="" width={size} height={size} className="shrink-0" />
      <span className="shrink-0 text-[17px] font-bold tracking-tight">Paidmark</span>
      {tagline && <span className="hidden min-w-0 truncate text-[13px] text-ink-faint md:inline">{tagline}</span>}
    </>
  );
  const cls = "flex min-w-0 items-center gap-2.5";
  return href ? (
    <a href={href} className={cls}>
      {inner}
    </a>
  ) : (
    <div className={cls}>{inner}</div>
  );
}

export function OpenStudioLink({ href }: { href: string }) {
  return (
    <a href={href} className="inline-flex shrink-0 items-center whitespace-nowrap px-1 py-1 font-semibold text-ink-faint hover:text-ink" data-testid="open-studio">
      Open Full Studio
    </a>
  );
}

/** Header for the standalone receipt and stats pages. */
export function PageShell({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  const { mode, copy } = useMode();
  const width = wide ? "max-w-[1200px]" : "max-w-[860px]";
  return (
    <div className="min-h-screen">
      <HeaderBar width={width} brand={<Brand href={withMode("/", mode)} tagline={copy.headerTagline} />} aside={<OpenStudioLink href={withMode("/?tab=passkey", mode)} />}>
        <ModeToggle />
        <LiveStatsLink />
        <TelegramLink />
      </HeaderBar>
      <main className={`mx-auto ${width} ${PAGE_PAD} py-8`}>{children}</main>
    </div>
  );
}
