import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CCTP_STELLAR_TESTNET, contractToBytes32Hex } from "@paidmark/sdk/browser";
import { COPY, ModeProvider } from "../mode";
import { mockFetch } from "../test/fetchMock";
import { MY_PASSKEY, fakeSig, makeInvoice, makeState, makeWallet } from "../test/fixtures";
import { AnchorCard, CctpPanel, EmbedSnippet, LiveCheckoutBanner, showcaseInvoice } from "./Rails";
import { SavingsCalculator } from "./SavingsCalculator";

vi.mock("../wallet", () => ({ signChallenge: vi.fn(async () => fakeSig()) }));

const wrap = (ui: React.ReactNode) => render(<ModeProvider>{ui}</ModeProvider>);

describe("rails copy", () => {
  it("says that the client's approval pays out, as release_milestone requires", () => {
    expect(COPY.plain.heroSubtitle).toContain("approves it with a fingerprint. That one payment reaches you");
  });

  it("shows the USDC settlement first and the third-party ramp cost inside the Paidmark card", () => {
    wrap(<SavingsCalculator state={makeState()} />);
    const card = screen.getByTestId("savings-rail-paidmark");
    expect(card.textContent).toContain("Third-party fiat on/off-ramp (~0.5% to 1.5%)");
    expect(screen.getByTestId("savings-ramp-fee").textContent).toMatch(/\$\d+\.\d{2} to \$\d+\.\d{2}/);
    // The headline saving already pays the highest cash-out fee.
    const headline = screen.getByTestId("savings-callout").textContent!;
    const [net, gross] = [...headline.matchAll(/\$([\d,.]+\d)/g)].map((m) => Number(m[1]!.replace(/,/g, "")));
    const highest = Number(/to \$([\d,.]+)$/.exec(screen.getByTestId("savings-ramp-fee").textContent!)![1]!.replace(/,/g, ""));
    expect(headline).toContain("even after cashing out to a bank");
    expect(net).toBeCloseTo(gross! - highest, 2);
    const usdc = screen.getByTestId("savings-usdc-preview");
    expect(usdc.textContent).toMatch(/Client sends [\d,.]+ USDC/);
    // XLM stays available as the second rail, after USDC.
    expect(card.textContent!.indexOf("USDC per")).toBeLessThan(card.textContent!.indexOf("XLM on the second rail"));
  });
});

describe("landing flow", () => {
  it("shows the client's invoice, its split and the showcase that is already paid", () => {
    const inv = makeInvoice({ id: "1008", pay_symbol: "USDC", status: "Funded", funded_amount: "53421048" });
    const state = makeState([inv]);
    expect(showcaseInvoice(state)?.id).toBe("1008");
    const onOpen = vi.fn();
    wrap(<LiveCheckoutBanner state={state} wallet={null} onOpenEscrow={onOpen} />);
    expect(screen.getByTestId("banner-open-checkout").getAttribute("href")).toBe("/?invoice=1008&mode=plain");
    expect(screen.getByTestId("hero-work").getAttribute("href")).toBe("/?view=work&mode=plain");
    expect(screen.getByTestId("hero-pay").textContent).toBe("or start with a new invoice and pay 2.00 EURC");
    const split = screen.getByTestId("banner-split").textContent!;
    for (const share of ["80%", "15%", "5%"]) expect(split).toContain(share);
    fireEvent.click(screen.getByTestId("banner-open-escrow"));
    expect(onOpen).toHaveBeenCalledWith(1008);
  });

  it("leads with EURC while the demo has enough test EURC to pay the invoice, and with USDC after that", () => {
    const { rerender } = wrap(<LiveCheckoutBanner state={makeState()} wallet={null} onOpenEscrow={vi.fn()} />);
    expect(screen.getByTestId("hero-pay-usdc").textContent).toMatch(/the same in USDC: \d\.\d\d at today's rate/);
    rerender(
      <ModeProvider>
        <LiveCheckoutBanner state={{ ...makeState(), demoEurcStroops: "19999999" }} wallet={null} onOpenEscrow={vi.fn()} />
      </ModeProvider>,
    );
    expect(screen.queryByTestId("hero-pay-usdc")).toBeNull();
    expect(screen.getByTestId("hero-pay").textContent).toMatch(/pay \d\.\d\d USDC/);
  });

  it.each([
    ["EURC", { demoEurcStroops: "20000000" }],
    ["USDC", null],
  ])("offers to pay before the live state has loaded, on an invoice any payer can settle in %s", async (pay, stock) => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      url === "/api/state" && stock ? new Response(JSON.stringify({ ...makeState(), ...stock })) : Response.json({ error: "relayer busy" }, { status: 503 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    wrap(<LiveCheckoutBanner state={null} wallet={null} onOpenEscrow={vi.fn()} />);
    expect(screen.queryByTestId("banner-open-checkout")).toBeNull();
    fireEvent.click(screen.getByTestId("hero-pay"));
    expect(await screen.findByText(/relayer busy/)).toBeTruthy();
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(url).toBe("/api/invoices/create");
    const body = JSON.parse(String(init!.body));
    expect(body).toMatchObject({ currency: "EUR", amount: "2", pay });
    expect(body).not.toHaveProperty("payer");
    vi.unstubAllGlobals();
  });
});

describe("Pay with Paidmark embed snippet", () => {
  it("is a copyable script tag for this origin and invoice", () => {
    wrap(<EmbedSnippet invoiceId={1008} />);
    const tag = `<script src="${window.location.origin}/embed/paidmark-button.js" data-invoice="1008"`;
    expect(screen.getByTestId("embed-snippet").textContent).toContain(`${tag} data-locked="" async></script>`);
    fireEvent.click(screen.getByLabelText("Pay button only"));
    expect(screen.getByTestId("embed-snippet").textContent).toContain(`${tag} async></script>`);
  });
});

describe("Circle CCTP panel", () => {
  it("routes the burn through the CctpForwarder and names the passkey account in the hook data", async () => {
    mockFetch({
      "GET /api/cctp/config": () => ({
        domain: 27,
        tokenMessengerMinter: CCTP_STELLAR_TESTNET.tokenMessengerMinter,
        messageTransmitter: CCTP_STELLAR_TESTNET.messageTransmitter,
        cctpForwarder: CCTP_STELLAR_TESTNET.cctpForwarder,
        cctpForwarderBytes32: contractToBytes32Hex(CCTP_STELLAR_TESTNET.cctpForwarder),
        sourceDomains: [{ domain: 6, name: "Base Sepolia" }],
        live: { localDomain: 27, messengerPaused: false, reachable: true, error: null },
        note: "",
      }),
      "GET /api/cctp/attestation/6/.*": () => ({ sourceDomain: 6, txHash: "x", status: 404, messages: [], error: "Message not found for provided parameters" }),
    });
    wrap(<CctpPanel account={MY_PASSKEY} />);
    const panel = screen.getByTestId("cctp-panel").textContent!;
    expect(panel).toContain(contractToBytes32Hex(CCTP_STELLAR_TESTNET.cctpForwarder));
    expect(panel).toContain(contractToBytes32Hex(MY_PASSKEY));
    expect(panel).toContain("not a W... invoice address");
    await waitFor(() => expect(screen.getByText("Domain 27 live")).toBeTruthy());
    fireEvent.change(screen.getByTestId("cctp-hash"), { target: { value: `0x${"ab".repeat(32)}` } });
    fireEvent.click(screen.getByTestId("cctp-lookup"));
    await waitFor(() => expect(screen.getByTestId("cctp-attestation").textContent).toContain("Message not found"));
    expect(screen.queryByTestId("cctp-receive")).toBeNull();
  });
});

describe("SDF Test Anchor card", () => {
  it("signs the SEP-45 challenge with the passkey and opens a SEP-24 deposit", async () => {
    const calls = mockFetch({
      "GET /api/anchor/info": () => ({ domain: "testanchor.stellar.org", toml: {}, sep24: { assetCode: "USDC", deposit: { enabled: true, min_amount: 1, max_amount: 10 }, withdraw: null }, sep24Error: null }),
      "POST /api/anchor/sep45/challenge": () => ({ account: MY_PASSKEY, authorizationEntries: "AAAA", validUntilLedger: 9, challengeHex32: "11".repeat(32), challengeBase64Url: "ERE", serverSignatureValid: true, webAuthContractId: "C" }),
      "POST /api/anchor/sep45/token": () => ({ account: MY_PASSKEY, status: 200, accepted: true, token: `x.${btoa(JSON.stringify({ sub: MY_PASSKEY }))}.y`, anchorError: null }),
      "POST /api/anchor/sep24/interactive": () => ({ kind: "deposit", status: 200, url: "https://anchor-ref-ui-testanchor.stellar.org?transaction_id=1", id: "1", anchorError: null }),
    });
    wrap(<AnchorCard wallet={makeWallet()} />);
    await waitFor(() => expect(screen.getByTestId("anchor-card").textContent).toContain("1 to 10 USDC"));
    fireEvent.click(screen.getByTestId("anchor-signin"));
    await waitFor(() => expect(screen.getByTestId("anchor-signed-in")).toBeTruthy());
    fireEvent.click(screen.getByTestId("anchor-deposit"));
    await waitFor(() => expect(screen.getByTestId("anchor-interactive-link").getAttribute("href")).toContain("anchor-ref-ui-testanchor.stellar.org"));
    const token = calls.find((c) => c.path === "/api/anchor/sep45/token")!.body as Record<string, unknown>;
    expect(token).toMatchObject({ account: MY_PASSKEY, authorizationEntries: "AAAA", validUntilLedger: 9, challengeHex32: "11".repeat(32) });
    expect(typeof token.signatureHex64).toBe("string");
  });

  it("for an invoice it signs the payment first, then opens the bank form with the anchor's fee on top", async () => {
    const onPaid = vi.fn();
    const calls = mockFetch({
      "GET /api/anchor/info": () => ({ domain: "testanchor.stellar.org", toml: {}, sep24: { assetCode: "USDC", deposit: { enabled: true, min_amount: 1, max_amount: 10 }, withdraw: null }, sep24Error: null }),
      "GET /api/invoices/1008/autopay\\?payer=.*": () => ({ status: "none" }),
      "POST /api/invoices/1008/autopay/prepare": () => ({ requestId: "r1", challengeHex32: "22".repeat(32), amountStroops: "21612345", validUntilLedger: 9 }),
      "POST /api/invoices/1008/autopay/submit": () => ({ status: "paid", txHash: "ab".repeat(32), amountStroops: "21612345", balanceStroops: "0" }),
      "POST /api/anchor/sep45/challenge": () => ({ account: MY_PASSKEY, authorizationEntries: "AAAA", validUntilLedger: 9, challengeHex32: "11".repeat(32), serverSignatureValid: true }),
      "POST /api/anchor/sep45/token": () => ({ account: MY_PASSKEY, status: 200, accepted: true, token: "x.e30.y", anchorError: null }),
      "POST /api/anchor/sep24/interactive": () => ({ kind: "deposit", status: 200, url: "https://testanchor.stellar.org/form", id: "9", anchorError: null }),
      "POST /api/anchor/sep24/transaction": () => ({ id: "9", kind: "deposit", status: "completed", amount_in: "2.41", amount_out: "2.169" }),
    });
    wrap(<AnchorCard wallet={makeWallet()} pay={{ invoiceId: 1008, symbol: "USDC", dueStroops: "21612345", onPaid }} />);
    const button = await screen.findByTestId("bank-pay-button");
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    fireEvent.click(button);
    // 10% of 2.41 is the anchor's; 2.169 USDC cover the 2.1612345 due.
    expect((await screen.findByTestId("bank-amount")).textContent).toContain("2.41");
    expect(calls.find((c) => c.path === "/api/anchor/sep24/interactive")!.body).toMatchObject({ kind: "deposit", amount: "2.41", account: MY_PASSKEY });
    const posts = calls.filter((c) => c.method === "POST").map((c) => c.path);
    expect(posts.indexOf("/api/invoices/1008/autopay/submit")).toBeLessThan(posts.indexOf("/api/anchor/sep24/interactive"));
    expect(screen.getByTestId("autopay").textContent).toContain("paid the invoice");
    await waitFor(() => expect(onPaid).toHaveBeenCalled());
  });

  it("without an account it offers to open one, and an invoice above the anchor's limit gets no button", async () => {
    mockFetch({
      "GET /api/anchor/info": () => ({ domain: "testanchor.stellar.org", toml: {}, sep24: { assetCode: "USDC", deposit: { enabled: true, min_amount: 1, max_amount: 10 }, withdraw: null }, sep24Error: null }),
      "GET /api/invoices/1008/autopay\\?payer=.*": () => ({ status: "none" }),
    });
    const open = vi.fn();
    const pay = { invoiceId: 1008, symbol: "USDC", dueStroops: "21612345", onPaid: vi.fn() };
    const { rerender } = render(<AnchorCard wallet={null} pay={pay} onOpenAccount={open} />);
    fireEvent.click(await screen.findByTestId("anchor-open-account"));
    expect(open).toHaveBeenCalledOnce();
    rerender(<AnchorCard wallet={makeWallet()} pay={{ ...pay, symbol: "USDC", dueStroops: "95000000" }} />);
    await waitFor(() => expect(screen.getByTestId("anchor-card").textContent).toContain("at most 10 USDC"));
    expect(screen.queryByTestId("bank-pay-button")).toBeNull();
  });

  it("sends the USDC the anchor waits for with one passkey tap and follows it to the end", async () => {
    let status = "pending_user_transfer_start";
    const calls = mockFetch({
      "GET /api/anchor/info": () => ({ domain: "testanchor.stellar.org", toml: {}, sep24: null, sep24Error: null }),
      "POST /api/anchor/sep45/challenge": () => ({ account: MY_PASSKEY, authorizationEntries: "AAAA", validUntilLedger: 9, challengeHex32: "11".repeat(32), serverSignatureValid: true }),
      "POST /api/anchor/sep45/token": () => ({ account: MY_PASSKEY, status: 200, accepted: true, token: "x.e30.y", anchorError: null }),
      "POST /api/anchor/sep24/interactive": () => ({ kind: "withdraw", status: 200, url: "https://testanchor.stellar.org/form", id: "7", anchorError: null }),
      "POST /api/anchor/sep24/transaction": () => ({ id: "7", kind: "withdrawal", status, amount_in: "1", amount_out: "0.9", amount_out_asset: "iso4217:USD" }),
      "POST /api/anchor/cashout/prepare": () => ({ requestId: "r1", challengeHex32: "22".repeat(32), amountStroops: "10000000" }),
      "POST /api/anchor/cashout/submit": () => {
        status = "completed";
        return { txHash: "cd".repeat(32), tx: {} };
      },
    });
    wrap(<AnchorCard wallet={makeWallet()} />);
    fireEvent.click(await screen.findByTestId("anchor-signin"));
    fireEvent.click(await screen.findByTestId("anchor-withdraw"));
    expect((await screen.findByTestId("anchor-transfer")).textContent).toContain("1 USDC out, 0.9 USD to the bank account");
    fireEvent.click(screen.getByTestId("anchor-send"));
    await waitFor(() => expect(screen.queryByTestId("anchor-send")).toBeNull());
    await waitFor(() => expect(screen.getByTestId("anchor-status").textContent).toContain("completed"), { timeout: 6000 });
    expect(calls.find((c) => c.path === "/api/anchor/cashout/prepare")!.body).toEqual({ token: "x.e30.y", id: "7", account: MY_PASSKEY });
    expect(calls.find((c) => c.path === "/api/anchor/cashout/submit")!.body).toMatchObject({ requestId: "r1" });
  }, 10_000);
});
