import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { InvoiceView } from "./api";
import { ClientCheckout } from "./ClientCheckout";
import { ModeProvider } from "./mode";
import { mockFetch } from "./test/fetchMock";
import { DEMO_PAYER, TX, makeDetail, makeInvoice, makeState, quote } from "./test/fixtures";

const tx = { txHash: TX, ledger: 1, explorerUrl: "x", cpuInstructions: 9, checkAuthCpuInstructions: 4, feeBumped: true, feeSource: "G", feeSponsoredStroops: 1, userFeeStroops: 0 };

function renderCheckout(inv: InvoiceView) {
  const calls = mockFetch({
    [`GET /api/invoices/${inv.id}`]: () => makeDetail(inv, inv.status === "Draft" ? { liveQuote: quote(inv.pay_symbol), txs: { funding: null, releases: {} } } : {}),
    "GET /api/quote\\?.*": () => quote(inv.pay_symbol),
    "POST /api/invoices/create": () => ({ invoiceId: 1050, muxedAddress: "W", txHash: TX, tx, quote: quote(), cancelCode: "c".repeat(32) }),
    "POST /api/invoices/1050/fund-demo": () => ({ txHash: TX, tx, muxedAddress: "W", fundedStroops: "1", lockedRate: "1", topUpTxHash: null }),
  });
  render(
    <ModeProvider>
      <ClientCheckout invoiceId={Number(inv.id)} state={makeState([inv])} wallet={null} />
    </ModeProvider>,
  );
  return calls;
}

describe("ClientCheckout", () => {
  it("renders a Funded USDC invoice: status, CAP-84 no-memo callout, W... address, USDC amounts and splits", async () => {
    const inv = makeInvoice();
    renderCheckout(inv);
    await screen.findByTestId("checkout-view");
    expect(screen.getByTestId("checkout-status").textContent).toBe("Funded");
    expect(screen.getByTestId("checkout-amount").textContent).toBe("5.00 EUR");
    expect(screen.getByTestId("no-memo-callout").textContent).toContain("No memo required (CAP-84)");
    const w = screen.getByTestId("checkout-muxed").textContent!;
    expect(w).toBe(inv.muxedAddress);
    expect(w).toMatch(/^W[A-Z2-7]{68}$/);
    expect(screen.getByText(/Locked in escrow/).textContent).toContain("5.3421 USDC");
    expect(screen.getByTestId("checkout-splits").textContent).toContain("Tax Vault (USDC)");
    expect(screen.getByTestId("checkout-splits").textContent).toContain("USDC");
    expect(screen.getByTestId("checkout-seller").textContent).toContain("Demo relayer (quick demo)");
    expect(screen.getByTestId("checkout-release").textContent).toBe("Approve & Release Milestone with Passkey (0 XLM Fee)");
    expect(screen.getByTestId("showcase-note")).toBeTruthy();
    expect(screen.queryByTestId("fresh-demo-banner")).toBeNull();
    expect((await screen.findByTestId("checkout-quote")).textContent).toContain("USDC");
  });

  it("states the 0-stroops-stranded scope precisely", async () => {
    renderCheckout(makeInvoice());
    await screen.findByTestId("checkout-view");
    expect(screen.getByText(/no stroop of the locked escrow is stranded \(funded = released \+ held \+ refunded\)/)).toBeTruthy();
  });

  it("offers both payment paths on a Draft XLM invoice", async () => {
    const inv = makeInvoice({ id: "1040", status: "Draft", pay_symbol: "XLM", payer: null, funded_amount: "0", funding_method: "None", locked_fx_rate_e7: "0" });
    renderCheckout(inv);
    await screen.findByTestId("pay-options");
    expect(screen.getByTestId("checkout-status").textContent).toBe("Awaiting Payment");
    expect(screen.getByTestId("checkout-pay-demo").textContent).toBe("Pay Gaslessly on Testnet (Demo Payer)");
    expect(screen.getByTestId("pay-mode-external").textContent).toBe("External Wallet (Varial / Freighter / SEP-0007)");
    expect(screen.getByText(/Amount due now/).textContent).toContain("XLM");
  });

  it("a completed USDC invoice opens a fresh 5 EUR USDC demo invoice, funded by the demo payer", async () => {
    // jsdom cannot navigate; it reports the attempted window.location.assign as an error.
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const inv = makeInvoice({ status: "Completed", released: [true, true], released_amount: "53421048" });
    const calls = renderCheckout(inv);
    const banner = await screen.findByTestId("fresh-demo-banner");
    expect(banner.textContent).toContain(`Invoice #${inv.id} is fully paid out.`);
    expect(banner.textContent).toContain("fresh 5 EUR invoice paid in USDC");
    const button = screen.getByTestId("open-fresh-demo");
    expect(button.textContent).toBe("Open a fresh live demo invoice ->");
    fireEvent.click(button);
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.path === "/api/invoices/1050/fund-demo")).toBe(true));
    const create = calls.find((c) => c.path === "/api/invoices/create")!;
    expect(create.body).toMatchObject({ currency: "EUR", amount: "5", pay: "USDC" });
    expect(inv.payer).toBe(DEMO_PAYER);
    await waitFor(() => expect(consoleError.mock.calls.some((c) => /navigation/.test(String(c[0])))).toBe(true));
  });

  it("a refunded XLM invoice offers a fresh 25 EUR XLM demo invoice", async () => {
    const inv = makeInvoice({ id: "1009", status: "Refunded", pay_symbol: "XLM", refunded_amount: "53421048" });
    renderCheckout(inv);
    const banner = await screen.findByTestId("fresh-demo-banner");
    expect(banner.textContent).toContain(`Invoice #1009 was refunded.`);
    expect(banner.textContent).toContain("fresh 25 EUR invoice paid in XLM");
  });
});
