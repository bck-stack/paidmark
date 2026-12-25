import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { ModeProvider } from "../mode";
import { CONTRACTOR, USDC_STUDIO_OPS, USDC_TAX_VAULT, makeDetail, makeInvoice, makeState } from "../test/fixtures";
import { TaxSummaryCard } from "./TaxSummaryCard";

afterEach(() => vi.restoreAllMocks());

describe("TaxSummaryCard", () => {
  it("books the tax and studio shares of an invoice that pays the demo studio", async () => {
    const inv = makeInvoice({ status: "PartiallyReleased", released: [true, false], released_amount: "26710524" });
    const payouts = [
      { recipient: CONTRACTOR, bps: 8000, amount: "21368419" },
      { recipient: USDC_TAX_VAULT, bps: 1500, amount: "4006578" },
      { recipient: USDC_STUDIO_OPS, bps: 500, amount: "1335527" },
    ];
    const receipt = { invoice_id: inv.id, milestone_index: 0, payout_amount: "26710524", payouts };
    vi.spyOn(api, "books").mockResolvedValue([makeDetail(inv, { receipts: [receipt] } as never)]);
    window.localStorage.setItem("paidmark-mode", "technical");
    const card = () => render(<ModeProvider><TaxSummaryCard state={makeState([inv])} /></ModeProvider>);
    const technical = card();
    expect((await screen.findByTestId("tax-vault")).textContent).toContain("4006578 stroops");
    expect(screen.getByTestId("tax-studio").textContent).toContain("1335527 stroops");
    expect(screen.getByTestId("tax-contractor").textContent).toContain("21368419 stroops");
    technical.unmount();
    window.localStorage.removeItem("paidmark-mode");
    card();
    expect((await screen.findByTestId("tax-vault")).textContent).toContain("0.40 USDC");
    expect(screen.getByTestId("tax-vault").textContent).not.toContain("stroops");
  });
});
