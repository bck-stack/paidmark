import type { AppState } from "../api";
import { usd } from "../format";
import { useMode } from "../mode";

export function Telemetry({ state, error }: { state: AppState | null; error: string | null }) {
  const { copy } = useMode();
  const t = copy.telemetry;
  const items: { label: string; tone?: string }[] = state
    ? [
        { label: t.network.endsWith("Protocol") ? `${t.network} ${state.ledger.protocolVersion}` : t.network },
        { label: `Ledger ${state.ledger.sequence.toLocaleString("en-US")}` },
        { label: `${t.eurUsd} ${usd(state.fx.eurc_usd_e7, 4)}` },
        { label: `USDC ${usd(state.fx.usdc_usd_e7, 4)}`, tone: state.fx.usdc_depeg_healthy ? undefined : "text-brick" },
        { label: `XLM ${usd(state.fx.xlm_usd_e7, 4)}` },
        {
          label: state.sponsor.active ? t.sponsorOn : t.sponsorLow,
          tone: state.sponsor.active ? "text-forest" : "text-ochre",
        },
      ]
    : [{ label: error ? `Live data unavailable: ${error}` : "Connecting to Stellar Testnet..." }];
  return (
    <div className="border-b border-line bg-paper" data-testid="telemetry">
      <div className="mx-auto flex max-w-[1200px] flex-wrap items-center gap-x-3 gap-y-1 px-6 py-2 text-[12px] text-ink-soft num">
        <span className={`h-2 w-2 shrink-0 rounded-full ${state ? "bg-forest" : "bg-ochre"}`} aria-hidden />
        {items.map((it, i) => (
          <span key={it.label} className={`whitespace-nowrap ${it.tone ?? ""}`}>
            {i > 0 && <span className="mr-3 text-line">·</span>}
            {it.label}
          </span>
        ))}
        {state?.fx.stale && <span className="font-semibold text-ochre">Oracle stale</span>}
      </div>
    </div>
  );
}
