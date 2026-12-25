import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { FxHealthJson } from "@paidmark/sdk/browser";
import { PriceSources, priceSources } from "./PriceSources";

const health = {
  xlm_usd_e7: "1200000",
  usdc_usd_e7: "9998000",
  eur_usd_e7: "11700000",
  oldest_timestamp: "999940",
  fiat_timestamp: "999700",
  ledger_timestamp: "1000000",
  max_staleness_secs: "900",
  fiat_max_staleness_secs: "3600",
  secondary_xlm_usd_e7: "1210000",
  secondary_usdc_usd_e7: "9999000",
  secondary_timestamp: "971200",
  secondary_max_staleness_secs: "43200",
  secondary_eur_usd_e7: "11690000",
  secondary_eur_timestamp: "900000",
  secondary_eur_window_secs: "90000",
  xlm_deviation_bps: 83,
  usdc_deviation_bps: 1,
  eur_deviation_bps: 8,
  max_deviation_bps: 200,
} as FxHealthJson;

describe("price sources", () => {
  it("measures the age at the ledger that answered, not at this device's clock", () => {
    expect(priceSources(health).map((s) => [s.name, s.age, s.limit, s.away])).toEqual([
      ["Reflector, crypto", 60, 900, null],
      ["Reflector, currencies", 300, 3_600, null],
      ["RedStone", 28_800, 43_200, 83],
      ["Chainlink", 100_000, 90_000, 8],
    ]);
  });

  it("says how old a price is and which one the contract no longer uses", () => {
    render(<PriceSources health={health} />);
    const rows = screen.getAllByRole("listitem").map((r) => r.textContent);
    expect(rows[2]).toContain("8 hours old, used for up to 12 hours, 0.83% from Reflector");
    expect(rows[2]).toContain("in use");
    expect(rows[3]).toContain("too old");
    expect(screen.getByText(/Reflector alone prices at most 1,000 USD/)).toBeTruthy();
  });
});
