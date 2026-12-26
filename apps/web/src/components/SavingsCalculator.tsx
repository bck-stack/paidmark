import { useMemo, useState, type ReactNode } from "react";
import { RAIL_BENCHMARKS, THIRD_PARTY_RAMP_FEE, calculateRailSavings, fromE7, type RailCost } from "@paidmark/sdk/browser";
import type { AppState } from "../api";
import { useMode } from "../mode";
import { Badge, Card, CardHeader, Segmented, inputBase } from "./ui";
import { plainDecimal } from "../format";

const PRESETS = ["500", "2500", "10000"] as const;

const money = (n: number): string => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const local = (n: number, currency: string): string =>
  `${currency === "EUR" ? "EUR " : "$"}${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Cross-border fee and FX savings calculator: bank wire, card, Wise and SEPA Instant next to Paidmark,
 * valued at the live Reflector rates from `/api/state`.
 */
export function SavingsCalculator({ state }: { state: AppState | null }) {
  const { mode } = useMode();
  const [currency, setCurrency] = useState<"EUR" | "USD">("EUR");
  const [amount, setAmount] = useState("2500");

  const s = useMemo(
    () =>
      calculateRailSavings({
        currency,
        amount: plainDecimal(amount),
        eurUsdE7: state?.fx.eur_usd_e7 ?? "0",
        usdcUsdE7: state?.fx.usdc_usd_e7,
        xlmUsdE7: state?.fx.xlm_usd_e7,
      }),
    [currency, amount, state?.fx.eur_usd_e7, state?.fx.usdc_usd_e7, state?.fx.xlm_usd_e7],
  );

  const rateNote = state
    ? `Live Reflector: EUR/USD ${fromE7(state.fx.eur_usd_e7, 4)} (fiat feed), USDC $${fromE7(state.fx.usdc_usd_e7, 4)}, XLM $${fromE7(state.fx.xlm_usd_e7, 4)}`
    : "Loading live Reflector rates...";
  const legacyName = s.cheapestAlternative === "wire" ? "a bank wire" : "a card processor";

  return (
    <Card>
      <CardHeader
        title="Cross-Border Fee & FX Savings Calculator"
        subtitle={mode === "plain" ? "What you actually keep from one invoice, by payment method." : rateNote}
        right={<Badge tone={state?.fx.stale ? "ochre" : "forest"}>{state ? (state.fx.stale ? "Oracle stale" : "Live rates") : "Connecting"}</Badge>}
      />
      <div className="space-y-4 p-5" data-testid="savings-calculator">
        <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
          <div>
            <p className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Invoice currency</p>
            <Segmented value={currency} onChange={setCurrency} testIdPrefix="savings-currency" options={[{ value: "EUR", label: "EUR" }, { value: "USD", label: "USD" }]} />
          </div>
          <div>
            <p className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Invoice amount ({currency})</p>
            <div className="flex flex-wrap items-center gap-2">
              <input
                className={`${inputBase} w-36`}
                value={amount}
                inputMode="decimal"
                aria-label="Invoice amount"
                data-testid="savings-amount"
                onChange={(e) => setAmount(e.target.value.trim())}
              />
              {PRESETS.map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setAmount(p)}
                  data-testid={`savings-preset-${p}`}
                  className={`rounded-md border px-2.5 py-1.5 text-[12px] font-semibold ${amount === p ? "border-ink bg-ink text-white" : "border-line bg-white text-ink-soft hover:text-ink"}`}
                >
                  {Number(p).toLocaleString("en-US")}
                </button>
              ))}
            </div>
          </div>
          {mode === "plain" && <p className="text-[12px] text-ink-faint">{rateNote}</p>}
        </div>

        {!s.valid ? (
          <p className="text-[13px] text-ink-faint">{state ? "Enter a positive amount to compare." : "Waiting for live Reflector rates..."}</p>
        ) : (
          <>
            <div className="grid gap-3 md:grid-cols-3">
              <RailColumn r={s.rails.wire} currency={currency} note={RAIL_BENCHMARKS.wire.note} />
              <RailColumn r={s.rails.card} currency={currency} note={RAIL_BENCHMARKS.card.note} />
              <RailColumn
                r={s.rails.paidmark}
                currency={currency}
                highlight
                note={RAIL_BENCHMARKS.paidmark.note}
                extra={
                  <>
                    <div className="num mt-2 flex items-baseline justify-between gap-2 rounded-md border border-ochre/30 bg-ochre-wash px-2 py-1.5 text-[12px]" data-testid="savings-ramp-fee">
                      <span className="text-ink-soft">{THIRD_PARTY_RAMP_FEE.label}</span>
                      <span className="text-right text-ink">
                        {money(s.rampFeeUsd.min)} to {money(s.rampFeeUsd.max)}
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] text-ink-faint">Only if you want the money in a bank. Charged by the cash-out provider, not by Paidmark. The saving below already subtracts the higher figure.</p>
                    {s.usdcPreviewStroops && (
                      <p className="num mt-2 text-[12px] text-ink-soft" data-testid="savings-usdc-preview">
                        Client sends <span className="font-semibold text-ink">{fromE7(s.usdcPreviewStroops, 2)} USDC</span>
                        {s.usdcPerUnitE7 && <span className="text-ink-faint"> ({fromE7(s.usdcPerUnitE7, 4)} USDC per {currency})</span>}
                      </p>
                    )}
                    {s.xlmPreviewStroops && (
                      <p className="num mt-0.5 text-[11px] text-ink-faint" data-testid="savings-xlm-preview">
                        or {fromE7(s.xlmPreviewStroops, 4)} XLM on the second rail
                      </p>
                    )}
                  </>
                }
              />
            </div>
            <div className="rounded-lg border border-line bg-paper px-4 py-3 text-[13px]" data-testid="savings-cheap-rails">
              <p className="font-semibold">Already cheap for a plain transfer</p>
              <ul className="mt-1.5 space-y-1 text-ink-soft">
                {currency === "EUR" && (
                  <li>
                    <span className="font-semibold text-ink">SEPA Instant: {money(s.rails.sepa.totalCostUsd)}</span>, {s.rails.sepa.settlement}. {RAIL_BENCHMARKS.sepa.note}.
                  </li>
                )}
                <li>
                  <span className="font-semibold text-ink">Wise: {money(s.rails.wise.totalCostUsd)}</span>, {s.rails.wise.settlement}. {RAIL_BENCHMARKS.wise.note}.
                </li>
              </ul>
              <p className="mt-2 text-ink-soft">
                {currency === "EUR"
                  ? "If you both have euro bank accounts and trust each other, use SEPA Instant. "
                  : "If you trust each other and want the money in a bank, Wise costs about the same as cashing out here. "}
                Paidmark is for the invoice where you do not: the money is locked before the work starts, paid out as each part is approved, and both sides hold the proof.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-forest/30 bg-forest-wash px-4 py-3" data-testid="savings-callout">
              <p className="text-[15px] font-bold text-forest">
                You keep {money(Math.max(0, s.keepMoreUsd - s.rampFeeUsd.max))} more
                <span className="ml-2 text-[13px] font-semibold">than {legacyName}, the cheaper of the two, even after cashing out to a bank</span>
              </p>
              <p className="num text-[12px] text-forest">
                {money(s.keepMoreUsd)} if you keep the USDC
              </p>
            </div>
          </>
        )}
        <p className="text-[11px] text-ink-faint" data-testid="savings-disclaimer">
          The wire and Wise figures come from Wise's public price comparison for 2,500 USD to EUR on 24 December 2026, the card figure from published card pricing; other amounts and routes differ. Paidmark values the invoice at the
          live Reflector mid-market rate: 0% protocol FX markup (excludes third-party fiat on/off-ramp fees). The payer's network fee is paid by the
          Paidmark sponsor through a FeeBumpTransaction.
        </p>
      </div>
    </Card>
  );
}

function RailColumn({ r, currency, note, highlight = false, extra }: { r: RailCost; currency: string; note: string; highlight?: boolean; extra?: ReactNode }) {
  return (
    <div className={`min-w-0 rounded-lg border p-4 ${highlight ? "border-forest/40 bg-white ring-2 ring-forest/15" : "border-line bg-paper"}`} data-testid={`savings-rail-${r.id}`}>
      <p className="text-[13px] font-semibold">{r.name}</p>
      <p className={`mt-0.5 text-[12px] font-semibold ${highlight ? "text-forest" : "text-ink-faint"}`}>{r.settlement}</p>
      <div className="num mt-3 space-y-1 text-[12px]">
        <Row k={highlight ? "Payer gas fee" : "Fees"} v={highlight ? `${money(r.payerGasUsd)} (FeeBump)` : money(r.feeUsd)} />
        <Row k={highlight ? "FX markup" : "FX spread / markup"} v={highlight ? "0% protocol markup" : money(r.fxCostUsd)} />
        <Row k={highlight ? "Cost before cash-out" : "Total cost"} v={`${money(r.totalCostUsd)} (${r.costPct.toFixed(2)}%)`} />
      </div>
      <p className="num mt-3 text-[20px] font-bold tracking-tight">{money(r.netUsd)}</p>
      <p className="num text-[12px] text-ink-faint">
        you keep{currency === "EUR" ? `, about ${local(r.netInvoiceCurrency, currency)}` : ""}
      </p>
      {extra}
      <p className="mt-2 text-[11px] leading-snug text-ink-faint">{note}</p>
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span className="text-ink-faint">{k}</span>
      <span className="text-right">{v}</span>
    </div>
  );
}
