import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ModeProvider } from "../mode";
import { mockFetch } from "../test/fetchMock";
import { MY_PASSKEY, TX, USDC_STUDIO_OPS, USDC_TAX_VAULT, fakeSig, makeState, makeWallet, quote } from "../test/fixtures";
import { InvoiceTab } from "./InvoiceTab";

vi.mock("../wallet", () => ({ signChallenge: vi.fn(async () => fakeSig()) }));

const tx = { txHash: TX, ledger: 1, explorerUrl: "x", cpuInstructions: 9, checkAuthCpuInstructions: 4, feeBumped: true, feeSource: "G", feeSponsoredStroops: 1, userFeeStroops: 0 };
const PREPARE_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

function renderTab(withWallet: boolean, openPasskeyTab = vi.fn()) {
  const calls = mockFetch({
    "GET /api/quote\\?.*": (_b, path) => quote(new URLSearchParams(path.split("?")[1]).get("pay") ?? "USDC"),
    "POST /api/invoices/create": () => ({ invoiceId: 1060, muxedAddress: "WRELAYER", txHash: TX, tx, quote: quote(), cancelCode: "d".repeat(32) }),
    "POST /api/invoices/prepare-create": (b) => ({
      requestId: PREPARE_ID,
      prepareId: PREPARE_ID,
      challengeHex32: "11".repeat(32),
      challengeBase64Url: "ERER",
      signer: (b as { creatorAccount: string }).creatorAccount,
      action: "create_invoice(#1061)",
      expiresAtLedger: 1,
    }),
    "POST /api/invoices/1060/fund-demo": (b) =>
      (b as { pay: string }).pay === "USDC"
        ? { txHash: TX, tx, muxedAddress: "WRELAYER", fundedStroops: "106300000", lockedRate: "1", topUpTxHash: TX }
        : { __status: 409, error: "the demo has no test EURC left right now", code: "TestEurcOut" },
    "POST /api/invoices/submit-create": () => ({ invoiceId: 1061, muxedAddress: "WPASSKEY", creator: MY_PASSKEY, txHash: TX, tx, quote: quote() }),
  });
  const onCreated = vi.fn();
  render(
    <ModeProvider>
      <InvoiceTab state={makeState()} wallet={withWallet ? makeWallet() : null} onCreated={onCreated} openInvoice={vi.fn()} openPasskeyTab={openPasskeyTab} />
    </ModeProvider>,
  );
  return { calls, onCreated };
}

/** Recipient addresses in the split editor, in order. */
const splitRecipients = () => screen.getAllByLabelText(/^Recipient \d address$/).map((x) => (x as HTMLInputElement).value);

describe("InvoiceTab defaults", () => {
  it("settles in EURC by default and keeps USDC and XLM one click away", async () => {
    renderTab(false);
    expect(screen.getByTestId("pay-EURC").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("pay-XLM").getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("usdc-preset").textContent).toBe("EUR -> USDC demo");
    expect(screen.getByTestId("xlm-preset").textContent).toBe("EUR -> XLM demo");
    fireEvent.click(screen.getByTestId("usdc-preset"));
    expect(screen.getByTestId("pay-USDC").getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(screen.getByTestId("quote-box").textContent).toContain("USDC"));
    fireEvent.click(screen.getByTestId("xlm-preset"));
    expect(screen.getByTestId("pay-XLM").getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(screen.getByTestId("quote-box").textContent).toContain("XLM"));
  });

  it("splits to the demo studio's accounts and offers EURC for euro invoices only", async () => {
    renderTab(false);
    await waitFor(() => expect(splitRecipients().slice(1)).toEqual([USDC_TAX_VAULT, USDC_STUDIO_OPS]));
    fireEvent.click(screen.getByTestId("pay-EURC"));
    expect(screen.getByText(/no exchange rate, no slippage/)).toBeTruthy();
    fireEvent.click(screen.getAllByText("USD", { selector: "button" })[0]!);
    expect(screen.queryByTestId("pay-EURC")).toBeNull();
    expect(screen.getByTestId("pay-USDC").getAttribute("aria-pressed")).toBe("true");
  });

  it("states the savings calculator's FX scope", () => {
    renderTab(false);
    expect(screen.getByTestId("savings-disclaimer").textContent).toContain("0% protocol FX markup (excludes third-party fiat on/off-ramp fees)");
    expect(screen.getByTestId("savings-rail-paidmark").textContent).toContain("0% protocol markup");
  });

  it("without a passkey offers only the zero-setup relayer issue path", () => {
    renderTab(false);
    expect(screen.getByTestId("create-invoice").textContent).toBe("Create Invoice on Testnet");
    expect(screen.queryByTestId("create-invoice-passkey")).toBeNull();
    expect(screen.getByTestId("seller-identity-note").textContent).toContain("Create a passkey in tab 1");
  });
});

describe("InvoiceTab passkey seller identity", () => {
  it("makes 'Issue with my Passkey' the primary action when a passkey is active, with the relayer as fallback", () => {
    renderTab(true);
    expect(screen.getByTestId("create-invoice-passkey").textContent).toBe("Issue with my Passkey (On-Chain Seller Identity, 0 XLM Fee)");
    expect(screen.getByTestId("create-invoice").textContent).toBe("Quick demo: issue via relayer");
  });

  it("issues through prepare-create and submit-create with the passkey account as creator", async () => {
    const { calls, onCreated } = renderTab(true);
    const button = screen.getByTestId("create-invoice-passkey") as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    const seller = await screen.findByTestId("created-seller");
    expect(seller.textContent).toContain("Your passkey smart account");
    const prep = calls.find((c) => c.path === "/api/invoices/prepare-create")!;
    expect(prep.body).toMatchObject({ creatorAccount: MY_PASSKEY, pay: "EURC", currency: "EUR", amount: "10", arbiter: null });
    expect((prep.body as { splits: unknown }).splits).toEqual([{ recipient: MY_PASSKEY, bps: 10_000 }]);
    const submit = calls.find((c) => c.path === "/api/invoices/submit-create")!;
    expect(submit.body).toMatchObject({ prepareId: PREPARE_ID });
    expect(submit.body).toHaveProperty("signatureHex64");
    expect(calls.some((c) => c.path === "/api/invoices/create")).toBe(false);
    expect(screen.queryByTestId("cancel-code")).toBeNull();
    expect(screen.getByTestId("muxed-address").textContent).toBe("WPASSKEY");
    expect(onCreated).toHaveBeenCalled();
  });

  it("lets the seller name an arbiter, but not one who is paid by the invoice", async () => {
    const { calls } = renderTab(true);
    const button = screen.getByTestId("create-invoice-passkey") as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(screen.getByTestId("arbiter-own"));
    expect(button.disabled).toBe(true);
    const type = (value: string) => fireEvent.change(screen.getByTestId("arbiter-address"), { target: { value } });
    type(MY_PASSKEY);
    expect(screen.getByText("The arbiter cannot be you or anyone this invoice pays")).toBeTruthy();
    expect(button.disabled).toBe(true);
    type(USDC_TAX_VAULT);
    fireEvent.click(button);
    await screen.findByTestId("created-seller");
    expect(calls.find((c) => c.path === "/api/invoices/prepare-create")!.body).toMatchObject({ arbiter: USDC_TAX_VAULT });
  });

  it("sends the terms the seller chose: one token, the end of a dispute, the discount and the due date", async () => {
    const { calls } = renderTab(true);
    const button = screen.getByTestId("create-invoice-passkey") as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
    fireEvent.click(screen.getByTestId("accept-either"));
    type("decision-days", "3");
    type("undecided-share", "70");
    fireEvent.click(screen.getByTestId("early-on"));
    fireEvent.click(screen.getByTestId("due-on"));
    type("early-days", "20");
    expect(screen.getByText("The discount cannot run past the due date")).toBeTruthy();
    expect(button.disabled).toBe(true);
    type("early-days", "7");
    type("early-percent", "2.5");
    type("late-percent", "5");
    fireEvent.click(button);
    await screen.findByTestId("created-seller");
    expect(calls.find((c) => c.path === "/api/invoices/prepare-create")!.body).toMatchObject({ alsoAccept: [], decisionHours: 72, undecidedBps: 7000, earlyDays: 7, earlyBps: 250, dueDays: 14, lateBps: 500 });
  });

  it("without a choice names no dates and leaves the second token to the server", async () => {
    const { calls } = renderTab(true);
    const button = screen.getByTestId("create-invoice-passkey") as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await screen.findByTestId("created-seller");
    const body = calls.find((c) => c.path === "/api/invoices/prepare-create")!.body as Record<string, unknown>;
    expect(body).toMatchObject({ decisionHours: 14 * 24, undecidedBps: 5000 });
    expect(["alsoAccept", "earlyDays", "earlyBps", "dueDays", "lateBps"].filter((k) => k in body)).toEqual([]);
  });

  it("a due date can pass within a minute, to see the late amount", async () => {
    const { calls } = renderTab(false);
    fireEvent.click(screen.getByTestId("due-on"));
    fireEvent.click(screen.getByTestId("due-rush"));
    const button = screen.getByTestId("create-invoice") as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(calls.find((c) => c.path === "/api/invoices/create")?.body).toMatchObject({ dueDays: 1 / 1440, lateBps: 500 }));
  });

  it("lets the seller name every recipient and refuses an address or a share that cannot work", async () => {
    const { calls } = renderTab(true);
    const button = screen.getByTestId("create-invoice-passkey") as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(screen.getByText("Add a recipient"));
    expect(button.disabled).toBe(true);
    expect(screen.getByText("Recipient 2 needs a Stellar address")).toBeTruthy();
    const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    type("Recipient 2 address", `${USDC_TAX_VAULT.slice(0, -1)}A`);
    expect(screen.getByText(/this is not a Stellar address/)).toBeTruthy();
    type("Recipient 2 address", MY_PASSKEY);
    expect(screen.getByText("Each address can appear only once")).toBeTruthy();
    type("Recipient 2 address", USDC_TAX_VAULT);
    type("Recipient 2 share in percent", "12.5");
    expect(screen.getByText("The shares must add up to 100%")).toBeTruthy();
    type("Recipient 1 share in percent", "87.5");
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await screen.findByTestId("created-seller");
    expect((calls.find((c) => c.path === "/api/invoices/prepare-create")!.body as { splits: unknown }).splits).toEqual([
      { recipient: MY_PASSKEY, bps: 8750 },
      { recipient: USDC_TAX_VAULT, bps: 1250 },
    ]);
    fireEvent.click(screen.getByText("Pay everything to me"));
    expect(splitRecipients()).toEqual([MY_PASSKEY]);
    expect((screen.getByLabelText("Remove recipient 1") as HTMLButtonElement).disabled).toBe(true);
  });

  it("the relayer fallback creates through /api/invoices/create and shows the cancel code", async () => {
    const { calls } = renderTab(true);
    const button = screen.getByTestId("create-invoice") as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    expect((await screen.findByTestId("created-seller")).textContent).toContain("Demo relayer (quick demo)");
    expect(screen.getByTestId("cancel-code").textContent).toContain("d".repeat(32));
    expect(calls.some((c) => c.path === "/api/invoices/prepare-create")).toBe(false);
    expect(window.localStorage.getItem("paidmark.cancelCodes")).toContain("1060");
  });

  it("pays in USDC when the demo has no test euros left, and says so in the result", async () => {
    const { calls } = renderTab(false);
    const button = screen.getByTestId("create-invoice") as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    fireEvent.click(await screen.findByTestId("pay-demo"));
    expect((await screen.findByTestId("funded-result")).textContent).toContain("10.6300 USDC locked in escrow");
    expect(calls.filter((c) => c.path.endsWith("/fund-demo")).map((c) => (c.body as { pay: string }).pay)).toEqual(["EURC", "USDC"]);
  });
});

describe("InvoiceTab Be the Client and demo cap", () => {
  it("without a passkey, Be the Client switches to tab 1", () => {
    const openPasskeyTab = vi.fn();
    renderTab(false, openPasskeyTab);
    expect(screen.getByTestId("be-the-client-title").textContent).toBe("Try with your own Passkey (Be the Client)");
    expect(screen.queryByTestId("be-client-usdc")).toBeNull();
    fireEvent.click(screen.getByTestId("be-client-create-passkey"));
    expect(openPasskeyTab).toHaveBeenCalledOnce();
  });

  it("with a passkey, Be the Client creates a 2 EUR -> XLM invoice bound to my passkey", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { calls } = renderTab(true);
    fireEvent.click(screen.getByTestId("be-client-xlm"));
    await waitFor(() => expect(calls.some((c) => c.path === "/api/invoices/create")).toBe(true));
    expect(calls.find((c) => c.path === "/api/invoices/create")!.body).toMatchObject({ amount: "2", currency: "EUR", pay: "XLM", payer: MY_PASSKEY });
    await waitFor(() => expect(consoleError.mock.calls.some((c) => /navigation/.test(String(c[0])))).toBe(true));
  });

  it("warns above the 50 EUR demo payer cap", async () => {
    renderTab(false);
    expect(screen.queryByTestId("demo-cap-note")).toBeNull();
    fireEvent.change(screen.getByDisplayValue("10"), { target: { value: "60" } });
    expect((await screen.findByTestId("demo-cap-note")).textContent).toContain("up to 50 EUR (55 USD)");
  });

  it("accepts comma decimal amounts such as 10,5 without turning 1,000 into 1", async () => {
    const { calls } = renderTab(false);
    const input = screen.getByDisplayValue("10");
    fireEvent.change(input, { target: { value: "1,000" } });
    expect((screen.getByTestId("create-invoice") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: "10,5" } });
    const button = screen.getByTestId("create-invoice") as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(calls.find((c) => c.path === "/api/invoices/create")?.body).toMatchObject({ amount: "10.5" }));
  });
});