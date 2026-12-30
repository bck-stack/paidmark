import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CCTP_EVM_MESSAGE_TRANSMITTER, CCTP_STELLAR_TESTNET, encodeReceiveMessage, contractToBytes32Hex } from "@paidmark/sdk/browser";
import { ModeProvider } from "../mode";
import { mockFetch } from "../test/fetchMock";
import { MY_PASSKEY, fakeSig, makeInvoice, makeState, makeWallet } from "../test/fixtures";
import { AnchorCard, CctpPanel, EmbedSnippet, NewInvoiceLinks, showcaseInvoice } from "./Rails";
import { SavingsCalculator } from "./SavingsCalculator";

vi.mock("../wallet", () => ({ signChallenge: vi.fn(async () => fakeSig()) }));

const wrap = (ui: React.ReactNode) => render(<ModeProvider>{ui}</ModeProvider>);

describe("rails copy", () => {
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
  it("opens the showcase that is already paid, or starts with a new invoice", () => {
    const state = makeState([makeInvoice({ id: "1008", pay_symbol: "USDC", status: "Funded", funded_amount: "53421048" })]);
    expect(showcaseInvoice(state)?.id).toBe("1008");
    wrap(<NewInvoiceLinks state={state} wallet={null} />);
    expect(screen.getByTestId("banner-open-checkout").getAttribute("href")).toBe("/?invoice=1008&mode=plain");
    expect(screen.getByTestId("hero-pay").textContent).toBe("Pay 2.00 EURC");
  });

  it("leads with EURC while the demo has enough test EURC to pay the invoice, and with USDC after that", () => {
    const { rerender } = wrap(<NewInvoiceLinks state={makeState()} wallet={null} />);
    expect(screen.getByTestId("hero-pay-usdc").textContent).toMatch(/^Pay \d\.\d\d USDC at today's rate$/);
    rerender(
      <ModeProvider>
        <NewInvoiceLinks state={{ ...makeState(), demoEurcStroops: "19999999" }} wallet={null} />
      </ModeProvider>,
    );
    expect(screen.queryByTestId("hero-pay-usdc")).toBeNull();
    expect(screen.getByTestId("hero-pay").textContent).toMatch(/^Pay \d\.\d\d USDC/);
  });

  it.each([
    ["EURC", { demoEurcStroops: "20000000" }],
    ["USDC", null],
  ])("offers to pay before the live state has loaded, on an invoice any payer can settle in %s", async (pay, stock) => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      url === "/api/state" && stock ? new Response(JSON.stringify({ ...makeState(), ...stock })) : Response.json({ error: "relayer busy" }, { status: 503 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    wrap(<NewInvoiceLinks state={null} wallet={null} />);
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

  it("gives the React component it uses itself, and shows it at work", () => {
    wrap(<EmbedSnippet invoiceId={1008} />);
    const tag = () => screen.getByTestId("embed-preview").querySelector("script")!;
    expect(tag().src).toBe(`${window.location.origin}/embed/paidmark-button.js`);
    expect({ ...tag().dataset }).toEqual({ invoice: "1008", locked: "" });
    fireEvent.click(screen.getByLabelText("React"));
    const code = screen.getByTestId("embed-code").textContent!;
    expect(code).toContain(`<PaidmarkCheckout invoiceId={1008} origin="${window.location.origin}" />`);
    expect(code).toContain("export function PaidmarkCheckout(");
    fireEvent.click(screen.getByLabelText("Pay button only"));
    expect(screen.getByTestId("embed-code").textContent).toContain("invoiceId={1008} buttonOnly origin");
    expect({ ...tag().dataset }).toEqual({ invoice: "1008" });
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

  it("shows loading states while anchor and CCTP info are in flight and avoids refetching when prefetched", async () => {
    let resolveAnchor!: (v: unknown) => void;
    let resolveCctp!: (v: unknown) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const path = new URL(String(input), window.location.origin).pathname;
        if (path === "/api/anchor/info") return new Promise((r) => (resolveAnchor = r));
        if (path === "/api/cctp/config") return new Promise((r) => (resolveCctp = r));
        return Promise.resolve(new Response("{}", { status: 200 }));
      }),
    );
    wrap(
      <>
        <AnchorCard wallet={makeWallet()} pay={{ invoiceId: 1008, symbol: "USDC", dueStroops: "20000000", onPaid: () => {} }} />
        <CctpPanel account={MY_PASSKEY} />
      </>,
    );
    expect(screen.getByTestId("anchor-loading").textContent).toContain("Connecting");
    expect(screen.getByTestId("cctp-loading").textContent).toContain("Checking");
    resolveAnchor(new Response(JSON.stringify({ domain: "testanchor.stellar.org", toml: {}, sep24: { assetCode: "USDC", deposit: { enabled: true, min_amount: 1, max_amount: 10 }, withdraw: null }, sep24Error: null }), { status: 200 }));
    resolveCctp(new Response(JSON.stringify({ domain: 27, tokenMessengerMinter: CCTP_STELLAR_TESTNET.tokenMessengerMinter, messageTransmitter: CCTP_STELLAR_TESTNET.messageTransmitter, cctpForwarder: CCTP_STELLAR_TESTNET.cctpForwarder, cctpForwarderBytes32: contractToBytes32Hex(CCTP_STELLAR_TESTNET.cctpForwarder), sourceDomains: [{ domain: 6, name: "Base Sepolia", fastFeeBps: 1 }], live: { localDomain: 27, messengerPaused: false, reachable: true, error: null }, note: "" }), { status: 200 }));
    await waitFor(() => {
      expect(screen.queryByTestId("anchor-loading")).toBeNull();
      expect(screen.queryByTestId("cctp-loading")).toBeNull();
    });
    vi.unstubAllGlobals();
  });

  it("sends USDC back to another chain: permission, burn, Circle's word, and the buyer's own wallet receives it", async () => {
    const [allowTx, burnTx, evmTx] = ["ab", "ef", "cd"].map((x) => x.repeat(32)) as [string, string, string];
    let asked = 0;
    const calls = mockFetch({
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
      "POST /api/cctp/return/prepare": () => ({ requestId: `ret-${++asked}`, challengeHex32: "33".repeat(32), step: asked === 1 ? "allow" : "send" }),
      "POST /api/cctp/return/submit": () => ({ txHash: asked === 1 ? allowTx : burnTx, tx: {} }),
      [`GET /api/cctp/attestation/27/${burnTx}`]: () => ({ messages: [{ status: "complete", message: "0x0102", attestation: "0x0304", readyToReceive: false }] }),
    });
    const sent: { to: string; data: string }[] = [];
    vi.stubGlobal("ethereum", {
      request: async ({ method, params }: { method: string; params?: unknown[] }) => {
        if (method === "eth_requestAccounts") return ["0x1111111111111111111111111111111111111111"];
        if (method === "eth_sendTransaction") return sent.push(params![0] as (typeof sent)[0]), `0x${evmTx}`;
        return method === "eth_getTransactionReceipt" ? { status: "0x1" } : null;
      },
    });
    wrap(<CctpPanel account={MY_PASSKEY} wallet={makeWallet()} />);
    const send = screen.getByTestId("cctp-return-send") as HTMLButtonElement;
    const mine = screen.getByTestId("cctp-return-mine") as HTMLInputElement;
    const address = (value: string) => fireEvent.change(screen.getByTestId("cctp-return-address"), { target: { value } });

    address("0x0000000000000000000000000000000000000000");
    expect(screen.getByTestId("cctp-return-address-error").textContent).toContain("not an address on Base Sepolia");
    expect(mine.disabled).toBe(true);
    address("0x1111111111111111111111111111111111111111");
    fireEvent.change(screen.getByTestId("cctp-return-amount"), { target: { value: "2.5" } });
    expect(send.disabled).toBe(true);
    fireEvent.click(mine);
    // Another chain needs the word for its own address again.
    fireEvent.change(screen.getByTestId("cctp-return-domain"), { target: { value: "0" } });
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("cctp-return-domain"), { target: { value: "6" } });
    fireEvent.click(mine);
    fireEvent.click(send);

    fireEvent.click(await screen.findByTestId("cctp-return-receive"));
    expect((await screen.findByTestId("cctp-return-done")).textContent).toContain("Base Sepolia");
    const prepared = calls.filter((c) => c.path === "/api/cctp/return/prepare");
    expect(prepared).toHaveLength(2);
    expect(prepared[1]!.body).toEqual({ account: MY_PASSKEY, destinationDomain: 6, evmRecipient: "0x1111111111111111111111111111111111111111", amountStroops: "25000000" });
    expect(sent).toEqual([{ from: "0x1111111111111111111111111111111111111111", to: CCTP_EVM_MESSAGE_TRANSMITTER, data: encodeReceiveMessage("0x0102", "0x0304") }]);
    vi.unstubAllGlobals();
  });
});
