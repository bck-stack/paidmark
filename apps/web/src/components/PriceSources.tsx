import { fromE7, type FxHealthJson } from "@paidmark/sdk/browser";
import { useMode } from "../mode";
import { Badge, Card, CardHeader } from "./ui";
import { timeLeft } from "./ReviewCard";

interface Source {
  name: string;
  prices: string;
  /** Seconds since the source published. */
  age: number;
  /** The contract refuses the price when it is older. */
  limit: number;
  /** Distance to Reflector, null for Reflector itself. */
  away: number | null;
}

/** What the exchange-rate guard reads, with the age of every price at the ledger that answered. */
export function priceSources(h: FxHealthJson): Source[] {
  const now = Number(h.ledger_timestamp);
  const usd = (symbol: string, e7: string) => `${symbol} $${fromE7(e7, 4)}`;
  const age = (at: string) => Math.max(0, now - Number(at));
  return [
    { name: "Reflector, crypto", prices: `${usd("XLM", h.xlm_usd_e7)}, ${usd("USDC", h.usdc_usd_e7)}`, age: age(h.oldest_timestamp), limit: Number(h.max_staleness_secs), away: null },
    { name: "Reflector, currencies", prices: usd("EUR", h.eur_usd_e7), age: age(h.fiat_timestamp), limit: Number(h.fiat_max_staleness_secs), away: null },
    {
      name: "RedStone",
      prices: `${usd("XLM", h.secondary_xlm_usd_e7)}, ${usd("USDC", h.secondary_usdc_usd_e7)}`,
      age: age(h.secondary_timestamp),
      limit: Number(h.secondary_max_staleness_secs),
      away: Math.max(Number(h.xlm_deviation_bps), Number(h.usdc_deviation_bps)),
    },
    { name: "Chainlink", prices: usd("EUR", h.secondary_eur_usd_e7), age: age(h.secondary_eur_timestamp), limit: Number(h.secondary_eur_window_secs), away: Number(h.eur_deviation_bps) },
  ];
}

/** Every price source of the invoices, how old its last price is and when the contract stops using it. */
export function PriceSources({ health }: { health: FxHealthJson }) {
  const plain = useMode().mode === "plain";
  return (
    <Card>
      <CardHeader
        title={plain ? "Where the exchange rate comes from" : "Price sources of paidmark-fx-guard"}
        subtitle={
          plain
            ? "Two independent sources for every price. When they disagree by more than 2%, no invoice is priced."
            : `Reflector prices, RedStone and Chainlink confirm. More than ${health.max_deviation_bps} bps apart: OracleDivergence.`
        }
      />
      <ul className="divide-y divide-line px-5" data-testid="price-sources">
        {priceSources(health).map((s) => (
          <li key={s.name} className="grid gap-x-4 gap-y-1 py-3 text-[13px] sm:grid-cols-[1fr_1.4fr_1.6fr_auto] sm:items-center">
            <span className="font-semibold">{s.name}</span>
            <span className="num">{s.prices}</span>
            <span className="text-ink-faint">
              {timeLeft(s.age)} old, used for up to {timeLeft(s.limit)}
              {s.away !== null && `, ${(s.away / 100).toFixed(2)}% from Reflector`}
            </span>
            <span>
              <Badge tone={s.age <= s.limit ? "forest" : "brick"}>{s.age <= s.limit ? "in use" : "too old"}</Badge>
            </span>
          </li>
        ))}
      </ul>
      <p className="border-t border-line px-5 py-3 text-[12px] leading-snug text-ink-faint">
        RedStone publishes when a price moves, and Chainlink's euro price has one round a day on Testnet, so both are hours old by design. While one of them is too old, Reflector alone prices at most 1,000 USD per invoice. An invoice in euros paid in EURC needs no price at all.
      </p>
    </Card>
  );
}
