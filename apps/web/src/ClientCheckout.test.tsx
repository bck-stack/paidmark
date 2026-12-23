import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { InvoiceView } from "./api";
import { ClientCheckout } from "./ClientCheckout";
import { ModeProvider } from "./mode";
import { mockFetch } from "./test/fetchMock";
import { DEMO_PAYER, MY_PASSKEY, TX, XLM_SAC, fakeSig, makeDetail, makeInvoice, makeState, makeWallet, quote } from "./test/fixtures";
import type { WalletRecord } from "./wallet";

vi.mock("./wallet", () => ({ signChallenge: vi.fn(async () => fakeSig()) }));

const tx = { txHash: TX, ledger: 1, explorerUrl: "x", cpuInstructions: 9, checkAuthCpuInstructions: 4, feeBumped: true, feeSource: "G", feeSponsoredStroops: 1, userFeeStroops: 0 };

function renderCheckout(inv: InvoiceView, wallet: WalletRecord | null = null) {
  const calls = mockFetch({
    [`GET /api/invoices/${inv.id}`]: () => makeDetail(inv, inv.status === "Draft" ? { liveQuote: quote(inv.pay_symbol), txs: { funding: null, releases: {} } } : {}),
    "GET /api/quote\\?.*": () => quote(inv.pay_symbol),
    "POST /api/invoices/create": () => ({ invoiceId: 1050, muxedAddress: "W", txHash: TX, tx, quote: quote(), cancelCode: "c".repeat(32) }),
    "POST /api/invoices/1050/fund-demo": () => ({ txHash: TX, tx, muxedAddress: "W", fundedStroops: "1", lockedRate: "1", topUpTxHash: null }),
    [`POST /api/invoices/${inv.id}/release/prepare`]: () => ({ requestId: "7c9e6679-7425-40de-944b-e07fc1f90ae7", challengeHex32: "33".repeat(32), signer: inv.payer, action: "release_milestone", expiresAtLedger: 1 }),
    [`POST /api/invoices/${inv.id}/release/submit`]: () => ({ txHash: TX, tx, result: { milestone_index: 0 } }),
    [`POST /api/invoices/${inv.id}/release`]: () => ({ txHash: TX, tx, receipt: { milestone_index: 0 } }),
    [`POST /api/invoices/${inv.id}/reconcile`]: (b) => ({
      mode: (b as { mode: string }).mode,
      invoiceId: Number(inv.id),
      muxedAddress: inv.muxedAddress,
      payer: (b as { payer?: string }).payer ?? inv.payer,
      transfer: null,
      txHash: TX,
      tx,
      fundedStroops: "929146430",
      fundingMethod: "DirectReconcile",
      lockedRate: "1",
    }),
  });
  render(
    <ModeProvider>
      <ClientCheckout invoiceId={Number(inv.id)} state={makeState([inv])} wallet={wallet} />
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
    expect(screen.getByTestId("checkout-release").textContent).toBe("Approve & Release as Demo Client (Server Test Key, 0 XLM Fee)");
    expect(screen.getByTestId("checkout-release-note").textContent).toContain("paid by the server-held Testnet demo key, so anyone without a device can try it immediately");
    expect(screen.getByTestId("showcase-note")).toBeTruthy();
    expect(screen.queryByTestId("fresh-demo-banner")).toBeNull();
    expect((await screen.findByTestId("checkout-quote")).textContent).toContain("USDC");
  });

  it("returns an unallocated deposit to the account that sent it", async () => {
    const inv = makeInvoice();
    const calls = mockFetch({
      [`GET /api/invoices/${inv.id}`]: () => makeDetail(inv),
      "GET /api/quote\\?.*": () => quote(inv.pay_symbol),
      [`POST /api/invoices/${inv.id}/refund-unallocated`]: () => ({ refundedStroops: "12500000", txRef: TX, refKind: "transfer", txHash: TX, tx, paySymbol: "USDC" }),
    });
    render(
      <ModeProvider>
        <ClientCheckout invoiceId={Number(inv.id)} state={makeState([inv])} wallet={null} />
      </ModeProvider>,
    );
    const button = (await screen.findByTestId("return-deposit-button")) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("return-deposit-sender"), { target: { value: DEMO_PAYER } });
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect((await screen.findByTestId("return-deposit-result")).textContent).toContain("1.2500000 USDC");
    expect(calls.find((c) => c.method === "POST")).toMatchObject({ path: `/api/invoices/${inv.id}/refund-unallocated`, body: { payer: DEMO_PAYER } });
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

describe("ClientCheckout signer labels and Be the Client", () => {
  it("an invoice paid by my own passkey releases with 'My Passkey', signed in this browser through release/prepare and release/submit", async () => {
    const inv = makeInvoice({ id: "1051", payer: MY_PASSKEY, reference: "Be the Client (my passkey, USDC)" });
    const calls = renderCheckout(inv, makeWallet());
    const button = await screen.findByTestId("checkout-release");
    expect(button.textContent).toBe("Approve & Release Milestone with My Passkey (0 XLM Fee)");
    expect(screen.getByTestId("checkout-release-note").textContent).toContain("Signed by your instant browser passkey, created in this browser");
    expect(screen.getByTestId("checkout-release-note").textContent).toContain("no server holds it");
    expect(screen.queryByTestId("showcase-note")).toBeNull();
    expect(screen.queryByTestId("be-the-client")).toBeNull();
    fireEvent.click(button);
    await screen.findByTestId("checkout-tx");
    const posts = calls.filter((c) => c.method === "POST").map((c) => c.path);
    expect(posts).toEqual(["/api/invoices/1051/release/prepare", "/api/invoices/1051/release/submit"]);
  });

  it("a demo-payer showcase invoice releases through the server demo key and says so", async () => {
    const calls = renderCheckout(makeInvoice({ id: "1003", pay_symbol: "XLM" }), makeWallet());
    const button = await screen.findByTestId("checkout-release");
    expect(button.textContent).toBe("Approve & Release as Demo Client (Server Test Key, 0 XLM Fee)");
    fireEvent.click(button);
    await screen.findByTestId("checkout-tx");
    const release = calls.find((c) => c.method === "POST")!;
    expect(release.path).toBe("/api/invoices/1003/release");
    expect(release.body).toEqual({ milestoneIndex: 0, mode: "demo" });
  });

  it("without a passkey, the Be the Client shortcut on a showcase invoice links to tab 1", async () => {
    renderCheckout(makeInvoice());
    const card = await screen.findByTestId("be-the-client");
    expect(screen.getByTestId("be-the-client-title").textContent).toBe("Try with your own Passkey (Be the Client)");
    expect(card.textContent).toContain("create your face unlock, fingerprint or Windows Hello passkey");
    const link = screen.getByTestId("be-client-create-passkey");
    expect(link.textContent).toBe("Create my Passkey in Tab 1 ->");
    expect(link.getAttribute("href")).toBe("/?tab=passkey&mode=plain");
    expect(screen.queryByTestId("be-client-usdc")).toBeNull();
  });

  it("with a passkey, Be the Client creates a 2 EUR -> USDC Draft bound to my passkey and opens its checkout, without demo funding", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const calls = renderCheckout(makeInvoice(), makeWallet());
    const button = await screen.findByTestId("be-client-usdc");
    expect(button.textContent).toBe("Create & Open 2 EUR -> USDC Invoice for My Passkey");
    expect(screen.getByTestId("be-client-xlm").textContent).toBe("Create & Open 2 EUR -> XLM Invoice for My Passkey");
    fireEvent.click(button);
    await waitFor(() => expect(calls.some((c) => c.path === "/api/invoices/create")).toBe(true));
    const create = calls.find((c) => c.path === "/api/invoices/create")!;
    expect(create.body).toMatchObject({ currency: "EUR", amount: "2", pay: "USDC", payer: MY_PASSKEY });
    await waitFor(() => expect(consoleError.mock.calls.some((c) => /navigation/.test(String(c[0])))).toBe(true));
    expect(calls.some((c) => c.path.endsWith("/fund-demo"))).toBe(false);
  });

  it("caps demo funding at 50 EUR: a 60 EUR Draft disables the demo payer and points to own funds", async () => {
    const inv = makeInvoice({ id: "1052", status: "Draft", pay_symbol: "XLM", payer: null, funded_amount: "0", funding_method: "None", locked_fx_rate_e7: "0", invoice_amount_e7: "600000000" });
    renderCheckout(inv);
    const pay = (await screen.findByTestId("checkout-pay-demo")) as HTMLButtonElement;
    expect(pay.disabled).toBe(true);
    expect(screen.getByTestId("demo-cap-note").textContent).toContain("up to 50 EUR (55 USD)");
  });
});

describe("ClientCheckout external wallet: copyable stellar CLI transfer", () => {
  const draft = () => makeInvoice({ id: "1040", status: "Draft", pay_symbol: "XLM", payer: null, funded_amount: "0", funding_method: "None", locked_fx_rate_e7: "0" });

  it("renders a memo-less stellar contract invoke transfer to the W... address with the SAC id and stroops", async () => {
    const inv = draft();
    renderCheckout(inv);
    fireEvent.click(await screen.findByTestId("pay-mode-external"));
    const cmd = screen.getByTestId("cli-command").textContent!;
    expect(cmd).toBe(
      [
        `stellar contract invoke --id ${XLM_SAC} --source-account <YOUR_TESTNET_ACCOUNT> \\`,
        `  --rpc-url https://soroban-testnet.stellar.org --network-passphrase "Test SDF Network ; September 2015" \\`,
        `  --send=yes -- transfer --from <YOUR_TESTNET_ACCOUNT> --to ${inv.muxedAddress} --amount 929146430`,
      ].join("\n"),
    );
    expect(cmd).toMatch(/--to W[A-Z2-7]{68} /);
    expect(cmd).not.toMatch(/memo/i);
    expect(screen.getByTestId("cli-copy").textContent).toBe("Copy CLI Command");
    expect(screen.getByTestId("cli-panel").textContent).toContain("click Reconcile Already-Sent Deposit to lock it into invoice #1040");
  });

  it("an unbound invoice reconciles an already-sent CLI transfer once the sending account is entered", async () => {
    const calls = renderCheckout(draft());
    fireEvent.click(await screen.findByTestId("pay-mode-external"));
    const reconcile = screen.getByTestId("sep7-reconcile") as HTMLButtonElement;
    expect(reconcile.disabled).toBe(true);
    const sender = "GABZYG5FQDBTFTQNNNKMKGEIBPN2IN3JSZH3JSOJX5ZSENG3HHYPQ5OE";
    fireEvent.change(screen.getByTestId("cli-sender"), { target: { value: sender } });
    expect(reconcile.disabled).toBe(false);
    fireEvent.click(reconcile);
    await screen.findByTestId("reconcile-result");
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.path).toBe("/api/invoices/1040/reconcile");
    expect(post.body).toEqual({ mode: "already-sent", payer: sender });
  });

  it("a USDC invoice's CLI command uses the USDC SAC", async () => {
    const inv = makeInvoice({ id: "1041", status: "Draft", payer: null, funded_amount: "0", funding_method: "None", locked_fx_rate_e7: "0" });
    renderCheckout(inv);
    fireEvent.click(await screen.findByTestId("pay-mode-external"));
    expect(screen.getByTestId("cli-command").textContent).toContain(`--id ${inv.pay_token} `);
    expect(screen.getByTestId("cli-command").textContent).toContain("--amount 107074000");
  });
});