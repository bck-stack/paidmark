import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { deriveDepositBoxAddress, offerSeal } from "@paidmark/sdk/browser";
import type { InvoiceView } from "./api";
import { ClientCheckout } from "./ClientCheckout";
import { invoicePayUri } from "./components/ExternalWalletPay";
import { reviewReminder, timeLeft } from "./components/ReviewCard";
import { ModeProvider } from "./mode";
import { ownSeal } from "./sealedOffers";
import { mockFetch } from "./test/fetchMock";
import { DEMO_PAYER, ESCROW, MY_PASSKEY, TX, USDC_SAC, XLM_SAC, fakeSig, makeDetail, makeInvoice, makeState, makeWallet, quote } from "./test/fixtures";
import { createPasskeyAccount } from "./passkeyAccount";
import { signChallenge, type WalletRecord } from "./wallet";

const device = vi.hoisted(() => ({ biometric: false }));
const onWallet = vi.fn();
vi.mock("./wallet", () => ({ signChallenge: vi.fn(async () => fakeSig()), isBrowserPasskeyAvailable: async () => device.biometric }));
vi.mock("./passkeyAccount", () => ({ recoveryFileOf: () => null, createPasskeyAccount: vi.fn(async () => makeWallet()) }));
const extension = vi.hoisted(() => ({ installed: false, address: "", network: "Test SDF Network ; September 2015", signed: [] as unknown[] }));
vi.mock("@stellar/freighter-api", () => ({
  isConnected: async () => ({ isConnected: extension.installed }),
  requestAccess: async () => ({ address: extension.address }),
  getNetworkDetails: async () => ({ networkPassphrase: extension.network }),
  signAuthEntry: async (...args: unknown[]) => {
    extension.signed.push(args);
    return { signedAuthEntry: "c2ln", signerAddress: extension.address };
  },
}));

const tx = { txHash: TX, ledger: 1, explorerUrl: "x", cpuInstructions: 9, checkAuthCpuInstructions: 4, feeBumped: true, feeSource: "G", feeSponsoredStroops: 1, userFeeStroops: 0 };

const EXTERNAL = "GB3KJPLFUYN5VL6R3GU3EGCGVCKFDSD7BEDX42HWG5BWFKB3KQGJJRMA";
const locked = (inv: InvoiceView, payer: string, fundingMethod: string) => ({ invoiceId: Number(inv.id), payer, transfer: null, txHash: TX, tx, fundedStroops: "929146430", fundingMethod, lockedRate: "1" });

function renderCheckout(inv: InvoiceView, wallet: WalletRecord | null = null, box: () => unknown = () => ({})) {
  const calls = mockFetch({
    [`GET /api/invoices/${inv.id}`]: () => makeDetail(inv, inv.status === "Draft" ? { liveQuote: quote(inv.pay_symbol), txs: { funding: null, releases: {} } } : {}),
    "GET /api/quote\\?.*": () => quote(inv.pay_symbol),
    "POST /api/invoices/create": () => ({ invoiceId: 1050, muxedAddress: "W", txHash: TX, tx, quote: quote(), cancelCode: "c".repeat(32) }),
    "POST /api/invoices/1050/fund-demo": () => ({ txHash: TX, tx, muxedAddress: "W", fundedStroops: "1", lockedRate: "1", topUpTxHash: null }),
    [`POST /api/invoices/${inv.id}/release/prepare`]: () => ({ requestId: "7c9e6679-7425-40de-944b-e07fc1f90ae7", challengeHex32: "33".repeat(32), signer: inv.payer, action: "release_milestone", expiresAtLedger: 1 }),
    [`POST /api/invoices/${inv.id}/release/submit`]: () => ({ txHash: TX, tx, result: { milestone_index: 0 } }),
    [`POST /api/invoices/${inv.id}/release`]: () => ({ txHash: TX, tx, receipt: { milestone_index: 0 } }),
    [`POST /api/invoices/${inv.id}/reconcile`]: (b) => locked(inv, (b as { payer: string }).payer, "DirectReconcile"),
    [`GET /api/invoices/${inv.id}/deposit-box\\?payer=.*`]: () => box(),
    [`POST /api/invoices/${inv.id}/fund-from-box`]: (b) => locked(inv, (b as { payer?: string }).payer ?? EXTERNAL, "DepositBox"),
  });
  render(
    <ModeProvider>
      <ClientCheckout invoiceId={Number(inv.id)} state={makeState([inv])} wallet={wallet} onWallet={onWallet} />
    </ModeProvider>,
  );
  return calls;
}

describe("an amount that follows the date", () => {
  const now = () => Math.floor(Date.now() / 1000);
  const day = 86_400;
  /** 2% off for a while, then due, then 5% more. The token costs exactly the invoice amount. */
  const open = (earlyIn: number, dueIn: number, live = "20000000") => {
    const dates = { early_until: String(now() + earlyIn), early_bps: 200, due_ts: String(now() + dueIn), late_bps: 500 };
    const inv = makeInvoice({ id: "1040", status: "Draft", payer: null, pay_symbol: "EURC", invoice_amount_e7: "20000000", quoted_pay_amount_stroops: "20000000", funded_amount: "0", funding_method: "None", locked_fx_rate_e7: "0", dates });
    mockFetch({ "GET /api/invoices/1040": () => makeDetail(inv, { liveQuote: { ...quote("EURC"), pay_amount_stroops: live }, txs: { funding: null, releases: {} } }), "GET /api/quote\\?.*": () => quote("EURC") });
    render(<ModeProvider><ClientCheckout invoiceId={1040} state={makeState([inv])} wallet={null} onWallet={onWallet} /></ModeProvider>);
  };
  const current = () => document.querySelector("[aria-current=step]")!.getAttribute("data-testid");

  it("shows all three amounts before anything is paid, and that the discount comes back", async () => {
    open(day, 2 * day);
    const terms = await screen.findByTestId("pay-dates");
    expect([...terms.querySelectorAll("li")].map((x) => x.textContent!.match(/[\d.]+ EUR$/)![0].slice(-8))).toEqual(["1.96 EUR", "2.00 EUR", "2.10 EUR"]);
    expect(current()).toBe("pay-date-early");
    expect(screen.getByTestId("pay-dates-note").textContent).toContain("Send the full 2.00 EURC. The contract looks at the date and sends 2%, 0.04 EURC, back to you");
    expect(screen.getByText(/Amount due now/).textContent).toContain("2.00 EURC");
  });

  it("asks for the plain amount after the discount, and names the fee after the due date", async () => {
    open(-day, day);
    expect((await screen.findByTestId("pay-dates-note")).textContent).toMatch(/^Due on .* After that, 5% is added once\.$/);
    expect(current()).toBe("pay-date-plain");
    cleanup();
    open(-2 * day, -day, "21000000");
    expect((await screen.findByTestId("pay-dates-note")).textContent).toContain("includes the 5% for a late payment");
    expect(current()).toBe("pay-date-late");
    expect(screen.getByText(/Amount due now/).textContent).toContain("2.10 EURC");
    // The rate did not move, so nothing asks for a new quote.
    expect((screen.getByTestId("checkout-pay-demo") as HTMLButtonElement).disabled).toBe(false);
  });

  it("says afterwards what came back or was added", async () => {
    renderCheckout(makeInvoice({ id: "1040", pay_symbol: "EURC", funded_amount: "19600000", discount_amount: "400000" }));
    expect((await screen.findByTestId("checkout-discount")).textContent).toContain("0.04 EURC came back to the client");
    cleanup();
    renderCheckout(makeInvoice({ id: "1040", pay_symbol: "EURC", late_fee_e7: "1000000" }));
    expect((await screen.findByTestId("checkout-late-fee")).textContent).toContain("includes 0.10 EUR");
    expect(screen.queryByTestId("pay-dates")).toBeNull();
  });
});

describe("the client's review", () => {
  const HASH = "cd".repeat(32);
  const now = () => Math.floor(Date.now() / 1000);
  const reviewOf = (over: object) => ({ milestone_index: 0, released: false, delivered_at: String(now() - 60), review_ends_at: String(now() - 60 + 7 * 86_400), disputed: false, disputed_at: "0", dispute_timeout_at: "0", file_hash: HASH, ...over });
  const studio = { online: true, backAt: null, turnedAway: 0, received: 1, repeats: 0, started: true, delivered: [0], files: [] };
  function show(inv: InvoiceView, first: object, wallet: WalletRecord | null = makeWallet(), after?: object, paid?: object) {
    let review = first;
    let receipts: object[] = [];
    let current = inv;
    const detail = () => {
      const d = makeDetail(current);
      return { ...d, receipts, milestoneReview: [review, d.milestoneReview![1]] };
    };
    const calls = mockFetch({
      [`GET /api/invoices/${inv.id}`]: detail,
      "GET /api/quote\\?.*": () => quote(),
      [`GET /api/invoices/${inv.id}/notifications`]: () => ({ delivery: null, studio, follow: "https://t.me/a_bot?start=watch_1008" }),
      [`POST /api/invoices/${inv.id}/milestones/0/dispute/prepare`]: () => ({ requestId: "7c9e6679-7425-40de-944b-e07fc1f90ae7", challengeHex32: "33".repeat(32), signer: inv.payer, action: "dispute_milestone", expiresAtLedger: 1 }),
      [`POST /api/invoices/${inv.id}/milestones/0/resolve/prepare`]: () => ({ requestId: "7c9e6679-7425-40de-944b-e07fc1f90ae7", challengeHex32: "33".repeat(32), signer: inv.arbiter, action: "resolve_dispute", expiresAtLedger: 1 }),
      [`POST /api/invoices/${inv.id}/milestones/0/offer/prepare`]: () => ({ requestId: "7c9e6679-7425-40de-944b-e07fc1f90ae7", challengeHex32: "33".repeat(32), signer: inv.payer, action: "offer_split", expiresAtLedger: 1 }),
      [`POST /api/invoices/${inv.id}/milestones/0/seal/prepare`]: () => ({ requestId: "7c9e6679-7425-40de-944b-e07fc1f90ae7", challengeHex32: "33".repeat(32), signer: inv.payer, action: "seal_offer", expiresAtLedger: 1 }),
      [`POST /api/invoices/${inv.id}/milestones/0/open-offers`]: () => {
        review = reviewOf({ released: true });
        return { opened: { settled: true, txHash: TX, tx } };
      },
      [`POST /api/invoices/${inv.id}/settle-dispute`]: () => ({ txHash: TX, tx, receipt: {} }),
      [`POST /api/invoices/${inv.id}/milestones/submit`]: () => {
        review = after ?? reviewOf({ disputed: true, disputed_at: String(now()), dispute_timeout_at: String(now() + 14 * 86_400 + 60) });
        if (paid) receipts = [paid];
        return { action: "dispute", txHash: TX, tx, result: null };
      },
      [`GET /api/invoices/${inv.id}/parcels`]: () => ({ parcels: [] }),
      [`POST /api/invoices/${inv.id}/studio/arbitrate`]: (b) => {
        current = (b as { payStudio: boolean }).payStudio ? makeInvoice({ ...inv, status: "PartiallyReleased", released: [true, false] }) : makeInvoice({ ...inv, status: "Refunded", refunded_amount: inv.funded_amount });
        return { txHash: TX, tx };
      },
    });
    render(
      <ModeProvider>
        <ClientCheckout invoiceId={Number(inv.id)} state={makeState([inv])} wallet={wallet} onWallet={onWallet} />
      </ModeProvider>,
    );
    return calls;
  }
  const mine = () => makeInvoice({ payer: MY_PASSKEY });

  it("shows the delivered work and the time left, takes an objection, and refunds everything when the arbiter agrees", async () => {
    const calls = show(mine(), reviewOf({}));
    expect((await screen.findByTestId("parcel-none-0")).textContent).toContain("no file is here");
    expect(screen.getByTestId("review-state").textContent).toBe("6 days 23 hours left");
    expect(screen.getByTestId("review-note").textContent).toContain("2.67 USDC goes out now");
    expect(screen.getByTestId("follow-telegram").getAttribute("href")).toContain("start=watch_1008");
    fireEvent.click(screen.getByTestId("checkout-dispute"));
    const arbiter = await screen.findByTestId("arbiter-client");
    expect(screen.getByTestId("review-state").textContent).toBe("Disputed, 14 days to settle");
    await waitFor(() => expect(screen.getByTestId("review-note").textContent).toContain("50% goes to the studio and 50% back to you"));
    expect(screen.queryByTestId("checkout-release")).toBeNull();
    // The answer is given: the box below must not say any more that silence pays the studio.
    expect(screen.getByTestId("keep-me-posted").textContent).toContain("stays locked until this is settled");
    expect(screen.getByTestId("keep-me-posted").textContent).not.toContain("goes to the studio");
    expect(arbiter.textContent).toBe("The client is right: refund 2.67 USDC and the 2.67 USDC of the open milestones");
    expect(screen.getByTestId("arbiter-scope").textContent).toContain("The dispute is about 2.67 USDC");
    expect(screen.getByTestId("checkout-milestones").textContent).toMatch(/Brand kit.*Disputed.*Launch assets.*Pending/);
    fireEvent.click(arbiter);
    await waitFor(() => expect(screen.getByTestId("checkout-status").textContent).toBe("Refunded"));
    expect(screen.getByTestId("checkout-tx").textContent).toContain("Refunded to the client");
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.at(-1)!.body).toEqual({ milestoneIndex: 0, payStudio: false });
    expect(posts.at(-2)!.body).toMatchObject({ requestId: "7c9e6679-7425-40de-944b-e07fc1f90ae7" });
  });

  it("leaves the decision to the arbiter the invoice names, who signs it with a key of their own", async () => {
    const disputed = reviewOf({ disputed: true, disputed_at: String(now()), dispute_timeout_at: String(now() + 14 * 86_400) });
    show(makeInvoice({ payer: MY_PASSKEY, arbiter: ESCROW }), disputed);
    expect((await screen.findByTestId("review-note")).textContent).toContain("The arbiter you both know, CCF27...ONEK, can decide too");
    expect(screen.queryByTestId("arbiter")).toBeNull();
    cleanup();
    const calls = show(makeInvoice({ arbiter: MY_PASSKEY }), disputed);
    fireEvent.click(await screen.findByTestId("arbiter-client"));
    expect(screen.getByText(/^The client disputed /)).toBeTruthy();
    expect(screen.queryByText(/^You disputed /)).toBeNull();
    await waitFor(() => expect(calls.some((c) => c.path === "/api/invoices/1008/milestones/submit")).toBe(true));
    expect(calls.find((c) => c.path.endsWith("/resolve/prepare"))!.body).toEqual({ payStudio: false });
    expect(calls.some((c) => c.path.endsWith("/studio/arbitrate"))).toBe(false);
  });

  it("settles a dispute by a split both sides name", async () => {
    const open = (over: object) => reviewOf({ disputed: true, disputed_at: String(now()), dispute_timeout_at: String(now() + 14 * 86_400), payer_offer: null, contractor_offer: null, ...over });
    const inv = makeInvoice({ payer: MY_PASSKEY, arbiter: null });
    const offered = show(inv, open({}), makeWallet(), open({ payer_offer: 3000 }));
    expect((await screen.findByTestId("review-note")).textContent).toContain("This invoice has no arbiter");
    expect(screen.queryByTestId("arbiter")).toBeNull();
    // Hidden is the default; an open offer is one tick away.
    expect(screen.queryByTestId("split-offer")).toBeNull();
    fireEvent.click(screen.getByTestId("split-secret"));
    fireEvent.change(screen.getByTestId("split-range"), { target: { value: "3000" } });
    expect(screen.getByTestId("split-parts").textContent).toBe("1.87 USDC back to you, 0.80 USDC to the studio");
    fireEvent.click(screen.getByTestId("split-offer"));
    expect((await screen.findByTestId("split-withdraw")).textContent).toBe("Take my offer back");
    expect(offered.find((c) => c.path.endsWith("/offer/prepare"))!.body).toEqual({ side: "client", studioBps: 3000 });
    cleanup();
    const receipt = { invoice_id: "1008", milestone_index: 0, label: "Brand kit", payout_amount: "13355262", payouts: [] };
    const accepted = show(inv, open({ payer_offer: 3000, contractor_offer: 5000 }), makeWallet(), reviewOf({ released: true, disputed: false }), receipt);
    expect((await screen.findByTestId("split-note")).textContent).toContain("You offered 30%, the studio asks for 50%");
    fireEvent.click(screen.getByTestId("split-accept"));
    expect((await screen.findByTestId("split-result-0")).textContent).toContain("1.34 USDC back to the client");
    expect(accepted.find((c) => c.path.endsWith("/offer/prepare"))!.body).toEqual({ side: "client", studioBps: 5000 });
    expect(screen.getByTestId("checkout-tx").textContent).toContain("Settled, both sides are paid");
  });

  it("hides the client's number in a seal and opens it once when the studio has sealed too", async () => {
    localStorage.clear();
    const at = String(now());
    const open = (over: object) => reviewOf({ disputed: true, disputed_at: at, dispute_timeout_at: String(now() + 14 * 86_400), payer_offer: null, contractor_offer: null, payer_sealed: null, contractor_sealed: null, ...over });
    const inv = makeInvoice({ payer: MY_PASSKEY, arbiter: null });
    const after = open({});
    const calls = show(inv, open({}), makeWallet(), after);
    fireEvent.change(await screen.findByTestId("split-range"), { target: { value: "7000" } });
    fireEvent.click(screen.getByTestId("split-seal"));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/milestones/submit"))).toBe(true));
    const body = calls.find((c) => c.path.endsWith("/seal/prepare"))!.body as { side: string; seal: string };
    const kept = ownSeal(1008, 0, "client")!;
    expect(body).toEqual({ side: "client", seal: kept.seal });
    expect(JSON.stringify(calls.map((c) => c.body))).not.toContain("7000");
    expect(kept.seal).toBe(await offerSeal({ invoice: 1008, milestone: 0, side: "client", studioBps: 7000, saltHex: kept.salt }));
    cleanup();

    // The page is opened again on the same device: only one seal so far, nothing is opened.
    const alone = show(inv, open({ payer_sealed: kept.seal }));
    expect((await screen.findByTestId("split-sealed")).textContent).toContain("The studio sees only that you made one");
    expect(alone.some((c) => c.path.endsWith("/open-offers"))).toBe(false);
    cleanup();

    const both = open({ payer_sealed: kept.seal, contractor_sealed: "ef".repeat(32) });
    const opened = show(inv, both);
    await waitFor(() => expect(opened.filter((c) => c.path.endsWith("/open-offers")).map((c) => c.body)).toEqual([{ side: "client", studioBps: 7000, salt: kept.salt }]));
    await waitFor(() => expect(ownSeal(1008, 0, "client")!.opened).toBeTruthy());
    cleanup();
    const again = show(inv, both);
    expect((await screen.findByTestId("split-sealed")).textContent).toContain("It is handed in. One transaction opens both");
    expect(again.some((c) => c.path.endsWith("/open-offers"))).toBe(false);
  });

  it("lets anyone apply the invoice's own split once the time to settle is over", async () => {
    const calls = show(makeInvoice({ undecided_bps: 7000 }), reviewOf({ disputed: true, disputed_at: String(now() - 7200), dispute_timeout_at: String(now() - 1) }), null);
    expect((await screen.findByTestId("review-note")).textContent).toContain("70% goes to the studio and 30% back to the client");
    expect(screen.queryByTestId("arbiter")).toBeNull();
    fireEvent.click(screen.getByTestId("settle-dispute"));
    await waitFor(() => expect(calls.some((c) => c.path === "/api/invoices/1008/settle-dispute")).toBe(true));
  });

  it("writes a calendar entry with an alarm one day before the review ends", () => {
    const ics = reviewReminder(1008, "Delivery; part 1, final", 1_800_000_000, "https://x.example/?invoice=1008");
    expect(ics).toContain("DTEND:20270115T080000Z");
    expect(ics).toContain("TRIGGER:-P1D");
    expect(ics).toContain('SUMMARY:Last hour to answer: "Delivery\\; part 1\\, final"\\, invoice #1008');
    expect(ics.split("\r\n").every((l) => !l.includes("\n"))).toBe(true);
  });

  it("offers no objection to someone who did not pay, and none after the time is over", async () => {
    show(makeInvoice(), reviewOf({}), null);
    expect(await screen.findByTestId("dispute-own-key")).toBeTruthy();
    expect(screen.queryByTestId("checkout-dispute")).toBeNull();
    cleanup();
    show(mine(), reviewOf({ review_ends_at: String(now() - 1) }));
    await screen.findByTestId("review-card");
    expect(screen.getByTestId("review-state").textContent).toBe("Review time is over");
    expect(screen.queryByTestId("checkout-dispute")).toBeNull();
  });

  it("waits for the studio while nothing has been delivered, and still lets the client approve", async () => {
    show(mine(), reviewOf({ delivered_at: "0", review_ends_at: "0", file_hash: null }));
    await waitFor(() => expect(screen.getByTestId("review-note").textContent).toContain("is handing in its work"));
    expect(screen.queryByTestId("review-preview")).toBeNull();
    expect((screen.getByTestId("checkout-release") as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    [7 * 86_400 - 1, "6 days 23 hours"],
    [86_400, "1 day"],
    [7_300, "2 hours"],
    [30, "1 minute"],
  ])("puts %i seconds into words", (s, words) => expect(timeLeft(s)).toBe(words));
});

describe("an invoice in EURC", () => {
  it("pays in USDC, and says so, when the demo's last test EURC went to another visitor", async () => {
    const inv = makeInvoice({ id: "1043", status: "Draft", pay_symbol: "EURC", payer: null, invoice_amount_e7: "20000000", quoted_pay_amount_stroops: "20000000", quoted_fx_rate_e7: "10000000", funded_amount: "0", funding_method: "None", locked_fx_rate_e7: "0", also_accepts: [{ symbol: "USDC", token: USDC_SAC, quoted_pay_amount_stroops: "21400000", quoted_fx_rate_e7: "10700000" }] });
    const calls = mockFetch({
      "GET /api/invoices/1043": () => makeDetail(inv, { liveQuote: { ...quote("EURC"), pay_amount_stroops: "20000000" }, txs: { funding: null, releases: {} } }),
      "GET /api/quote\\?.*": () => quote("EURC"),
      "POST /api/invoices/1043/fund-demo": (b) => ((b as { pay: string }).pay === "USDC" ? { txHash: TX, tx, muxedAddress: "W", fundedStroops: "21400000", lockedRate: "1", topUpTxHash: null } : { __status: 409, error: "the demo has no test EURC left right now", code: "TestEurcOut" }),
    });
    render(
      <ModeProvider>
        <ClientCheckout invoiceId={1043} state={makeState([inv])} wallet={null} onWallet={onWallet} />
      </ModeProvider>,
    );
    fireEvent.click(await screen.findByTestId("checkout-pay-demo"));
    expect((await screen.findByTestId("eurc-out")).textContent).toContain("the payment goes on in USDC");
    await screen.findByTestId("checkout-tx");
    expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([{ pay: "EURC" }, { pay: "USDC" }]);
    expect(screen.queryByText(/no test EURC left/)).toBeNull();
  });

  it("shows no exchange rate, asks for the EURC of Circle's issuer, and opens a fresh one in EURC", async () => {
    renderCheckout(makeInvoice({ id: "1041", status: "Draft", pay_symbol: "EURC", payer: null, invoice_amount_e7: "20000000", quoted_pay_amount_stroops: "20000000", quoted_fx_rate_e7: "10000000", funded_amount: "0", funding_method: "None", locked_fx_rate_e7: "0" }));
    expect((await screen.findByTestId("checkout-one-to-one")).textContent).toContain("2.00 EUR is 2.00 EURC");
    expect(screen.queryByTestId("cctp-panel")).toBeNull();
    const uri = invoicePayUri(makeInvoice({ pay_symbol: "EURC" }), DEMO_PAYER, "20000000");
    expect(uri).toContain("asset_code=EURC");
    expect(uri).toContain("GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO");
  });
});

describe("ClientCheckout", () => {
  it("says what is still locked after a payout, not what was locked at first", async () => {
    renderCheckout(makeInvoice({ status: "PartiallyReleased", released: [true, false], released_amount: "26710524" }));
    await screen.findByTestId("checkout-view");
    expect(screen.queryByText(/Locked in escrow/)).toBeNull();
    expect(screen.getByTestId("checkout-still-locked").textContent).toBe("Still in escrow: 2.67 USDC");
    expect(screen.getByTestId("checkout-still-locked").parentElement!.textContent).toContain("Paid: 5.34 USDC");
  });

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
    expect(screen.getByText("Already paid")).toBeTruthy();
    expect(screen.queryByText(/Scan to pay/)).toBeNull();
    expect(screen.getByText(/Locked in escrow/).textContent).toContain("5.34 USDC");
    expect(screen.getByTestId("checkout-splits").textContent).toContain("Tax Vault");
    expect(screen.getByTestId("checkout-splits").textContent).toContain("USDC");
    expect(screen.getByTestId("checkout-seller").textContent).toContain("Demo relayer (quick demo)");
    expect(screen.getByTestId("checkout-release").textContent).toMatch(/^I already have the work, pay [\d.]+ (USDC|XLM)$/);
    expect(screen.getByTestId("checkout-release-note").textContent).toContain("paid by the server-held Testnet demo key, so anyone without a device can try it immediately");
    expect(screen.getByTestId("showcase-note")).toBeTruthy();
    expect(screen.queryByTestId("fresh-demo-banner")).toBeNull();
    expect((await screen.findByTestId("checkout-quote")).textContent).toContain("USDC");
  });

  it("returns a stray deposit: the payer's deposit address first, then the shared W... address", async () => {
    const inv = makeInvoice();
    const calls = mockFetch({
      [`POST /api/invoices/${inv.id}/refund-box`]: () => ({ __status: 409, error: "empty", code: "NothingToRefund" }),
      [`GET /api/invoices/${inv.id}`]: () => makeDetail(inv),
      "GET /api/quote\\?.*": () => quote(inv.pay_symbol),
      [`POST /api/invoices/${inv.id}/refund-unallocated`]: () => ({ refundedStroops: "12500000", txRef: TX, refKind: "transfer", txHash: TX, tx, paySymbol: "USDC" }),
    });
    render(
      <ModeProvider>
        <ClientCheckout invoiceId={Number(inv.id)} state={makeState([inv])} wallet={null} onWallet={onWallet} />
      </ModeProvider>,
    );
    const button = (await screen.findByTestId("return-deposit-button")) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("return-deposit-sender"), { target: { value: DEMO_PAYER } });
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect((await screen.findByTestId("return-deposit-result")).textContent).toContain("1.25 USDC");
    expect(calls.filter((c) => c.method === "POST").map((c) => [c.path, c.body])).toEqual([
      [`/api/invoices/${inv.id}/refund-box`, { payer: DEMO_PAYER }],
      [`/api/invoices/${inv.id}/refund-unallocated`, { payer: DEMO_PAYER, pay: "USDC" }],
    ]);
  });

  it("states the 0-stroops-stranded scope precisely", async () => {
    window.localStorage.setItem("paidmark-mode", "technical");
    renderCheckout(makeInvoice());
    await screen.findByTestId("checkout-view");
    expect(screen.getByText(/no stroop of the locked escrow is stranded \(funded = released \+ held \+ refunded\)/)).toBeTruthy();
    window.localStorage.removeItem("paidmark-mode");
  });

  it("offers both payment paths on a Draft XLM invoice", async () => {
    const inv = makeInvoice({ id: "1040", status: "Draft", pay_symbol: "XLM", payer: null, funded_amount: "0", funding_method: "None", locked_fx_rate_e7: "0" });
    renderCheckout(inv);
    await screen.findByTestId("pay-options");
    expect(screen.getByTestId("checkout-status").textContent).toBe("Awaiting Payment");
    expect(screen.getByText("Scan to open invoice #1040")).toBeTruthy();
    // A plain transfer to the shared address needs the arbiter, so an unpaid invoice offers no copy button for it.
    expect(screen.getByTestId("checkout-address-note").textContent).toContain("deposit address of your own");
    expect(screen.queryByTestId("checkout-copy-address")).toBeNull();
    expect(screen.getByTestId("checkout-pay-demo").textContent).toBe("Pay Gaslessly on Testnet (Demo Payer)");
    expect(screen.getByTestId("pay-mode-external").textContent).toBe("Any Stellar Wallet");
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
    // Nothing is pending any more, and no split is announced for money that went back.
    expect(screen.getByTestId("checkout-milestones").textContent).not.toContain("Pending");
    expect(screen.getByTestId("checkout-milestones").textContent).toContain("Refunded");
    expect(screen.queryByTestId("checkout-splits")).toBeNull();
    expect((screen.getByTestId("checkout-more") as HTMLDetailsElement).open).toBe(false);
  });
});

describe("ClientCheckout signer labels and Be the Client", () => {
  it("an invoice paid by my own passkey releases with 'My Passkey', signed in this browser through release/prepare and release/submit", async () => {
    const inv = makeInvoice({ id: "1051", payer: MY_PASSKEY, reference: "Be the Client (my passkey, USDC)" });
    const calls = renderCheckout(inv, makeWallet());
    const button = await screen.findByTestId("checkout-release");
    expect(button.textContent).toMatch(/^I already have the work, pay [\d.]+ (USDC|XLM)$/);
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
    expect(button.textContent).toMatch(/^I already have the work, pay [\d.]+ (USDC|XLM)$/);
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

describe("ClientCheckout: first-time client", () => {
  const draft = (over: Partial<InvoiceView> = {}) =>
    makeInvoice({ id: "1040", status: "Draft", payer: null, quoted_pay_amount_stroops: quote("USDC").pay_amount_stroops, funded_amount: "0", funding_method: "None", locked_fx_rate_e7: "0", ...over });
  const open = (inv: InvoiceView, submit: () => unknown = () => ({ txHash: TX, tx, result: {} })) => {
    const calls = mockFetch({
      [`GET /api/invoices/${inv.id}`]: () => makeDetail(inv, { liveQuote: quote("USDC"), txs: { funding: null, releases: {} } }),
      "GET /api/quote\\?.*": () => quote("USDC"),
      [`POST /api/invoices/${inv.id}/fund/prepare`]: () => ({ requestId: "r1", challengeHex32: "33".repeat(32), signer: MY_PASSKEY, action: "x", expiresAtLedger: 1 }),
      [`POST /api/invoices/${inv.id}/fund/submit`]: submit,
    });
    // As in the app: a new account becomes the page's wallet at once.
    const Page = () => {
      const [wallet, setWallet] = useState<WalletRecord | null>(null);
      return <ClientCheckout invoiceId={Number(inv.id)} state={makeState([inv])} wallet={wallet} onWallet={(w) => (onWallet(w), setWallet(w))} />;
    };
    render(
      <ModeProvider>
        <Page />
      </ModeProvider>,
    );
    return calls;
  };

  it("one press opens a passkey account on this device and pays from it", async () => {
    device.biometric = true;
    onWallet.mockClear();
    const calls = open(draft());
    const button = await screen.findByTestId("checkout-pay-new-passkey");
    expect(button.textContent).toBe("Pay with Face ID or Fingerprint");
    // The app stores the new account while the payment still runs: the button and its step text must stay.
    let noteAfterAccount: string | null = null;
    vi.mocked(signChallenge).mockImplementationOnce(async () => {
      await waitFor(() => expect(screen.getByTestId("new-passkey-note").textContent).toContain("ready"));
      noteAfterAccount = screen.getByTestId("new-passkey-note").textContent;
      expect(screen.queryByTestId("checkout-pay-wallet")).toBeNull();
      return fakeSig();
    });
    fireEvent.click(button);
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/fund/submit"))).toBe(true));
    expect(createPasskeyAccount).toHaveBeenLastCalledWith("biometric", "own", { invoiceId: 1040, symbol: "USDC" });
    expect(calls.find((c) => c.path.endsWith("/fund/prepare"))!.body).toEqual({ payer: makeWallet().meta.accountAddress, pay: "USDC" });
    expect(onWallet).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId("checkout-tx")).toBeTruthy();
    expect(noteAfterAccount).toBe("Your account is ready. Confirm the payment with your device.");
  });

  it("keeps the new account when the payment fails, and says what went wrong", async () => {
    device.biometric = false;
    onWallet.mockClear();
    open(draft(), () => ({ __status: 422, error: "SlippageExceeded", code: "SlippageExceeded" }));
    const button = await screen.findByTestId("checkout-pay-new-passkey");
    expect(button.textContent).toBe("Pay with a New Passkey in This Browser");
    fireEvent.click(button);
    expect(await screen.findByText(/SlippageExceeded/)).toBeTruthy();
    expect(createPasskeyAccount).toHaveBeenLastCalledWith("instant", "own", { invoiceId: 1040, symbol: "USDC" });
    expect(onWallet).toHaveBeenCalledTimes(1);
  });

  it("is not offered on an invoice bound to another payer or above the demo ceiling", async () => {
    device.biometric = true;
    open(draft({ payer: DEMO_PAYER }));
    await screen.findByTestId("checkout-pay-demo");
    expect(screen.queryByTestId("checkout-pay-new-passkey")).toBeNull();
  });
});

describe("ClientCheckout: Varial (Freighter) extension", () => {
  const PAYER = "GBS4CXNTZZC2IUN64LUMTPNZMUDAQBCA3ETK5NATSYVMV4YZYTUIXA2M";
  const REQUEST = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  const prepared = { requestId: REQUEST, challengeHex32: "33".repeat(32), signer: PAYER, action: "x", expiresAtLedger: 1, authPreimageXdr: "cHJl" };
  const open = (inv: InvoiceView) => {
    const calls = mockFetch({
      [`GET /api/invoices/${inv.id}`]: () => makeDetail(inv, inv.status === "Draft" ? { liveQuote: quote("USDC"), txs: { funding: null, releases: {} } } : {}),
      "GET /api/quote\\?.*": () => quote("USDC"),
      [`POST /api/invoices/${inv.id}/(fund|release)/prepare`]: () => prepared,
      [`POST /api/invoices/${inv.id}/(fund|release)/submit`]: () => ({ txHash: TX, tx, result: {} }),
    });
    render(
      <ModeProvider>
        <ClientCheckout invoiceId={Number(inv.id)} state={makeState([inv])} wallet={null} onWallet={onWallet} />
      </ModeProvider>,
    );
    return calls;
  };
  const draft = () => makeInvoice({ id: "1040", status: "Draft", payer: null, quoted_pay_amount_stroops: quote("USDC").pay_amount_stroops, funded_amount: "0", funding_method: "None", locked_fx_rate_e7: "0" });
  const posts = (calls: { path: string; body?: unknown }[]) => calls.filter((c) => /(prepare|submit)$/.test(c.path)).map((c) => [c.path.split("/").slice(-2).join("/"), c.body]);

  it("pays with one wallet signature, bound to the account the wallet names", async () => {
    Object.assign(extension, { installed: true, address: PAYER, signed: [] });
    const calls = open(draft());
    fireEvent.click(await screen.findByTestId("pay-mode-external"));
    fireEvent.click(await screen.findByTestId("stellar-wallet-pay-button"));
    await waitFor(() => expect(posts(calls)).toHaveLength(2));
    expect(posts(calls)).toEqual([
      ["fund/prepare", { payer: PAYER, pay: "USDC" }],
      ["fund/submit", { requestId: REQUEST, walletSignatureBase64: "c2ln" }],
    ]);
    expect(extension.signed).toEqual([["cHJl", { address: PAYER, networkPassphrase: "Test SDF Network ; September 2015" }]]);
  });

  it("offers no extension button where none is installed", async () => {
    Object.assign(extension, { installed: false });
    open(draft());
    fireEvent.click(await screen.findByTestId("pay-mode-external"));
    await screen.findByTestId("deposit-payer");
    expect(screen.queryByTestId("stellar-wallet-pay")).toBeNull();
  });

  it("the wallet that paid approves the milestone; another account or network is refused before signing", async () => {
    Object.assign(extension, { installed: true, address: EXTERNAL, signed: [] });
    const calls = open(makeInvoice({ payer: PAYER }));
    const button = await screen.findByTestId("checkout-release");
    expect(button.textContent).toMatch(/^I already have the work, pay [\d.]+ (USDC|XLM)$/);
    fireEvent.click(button);
    expect(await screen.findByText(/The wallet is on account GB3KJP...JRMA/)).toBeTruthy();
    Object.assign(extension, { address: PAYER, network: "Public Global Stellar Network ; September 2015" });
    fireEvent.click(button);
    expect(await screen.findByText(/Switch it to Testnet/)).toBeTruthy();
    expect(extension.signed).toEqual([]);
    Object.assign(extension, { network: "Test SDF Network ; September 2015" });
    fireEvent.click(button);
    await waitFor(() => expect(posts(calls).at(-1)).toEqual(["release/submit", { requestId: REQUEST, walletSignatureBase64: "c2ln" }]));
  });
});

describe("ClientCheckout: pay from any wallet through the deposit address", () => {
  const PAYER = "GABZYG5FQDBTFTQNNNKMKGEIBPN2IN3JSZH3JSOJX5ZSENG3HHYPQ5OE";
  const draft = (over: Partial<InvoiceView> = {}) =>
    makeInvoice({ id: "1040", status: "Draft", pay_symbol: "XLM", payer: null, funded_amount: "0", funding_method: "None", locked_fx_rate_e7: "0", ...over });
  const addressOf = (inv: InvoiceView) => deriveDepositBoxAddress({ escrowContractId: ESCROW, invoiceId: inv.id, payer: PAYER, networkPassphrase: "Test SDF Network ; September 2015" });
  const token = (paySymbol: string, balanceStroops: string, dueStroops: string, fundable = false) => ({ paySymbol, balanceStroops, dueStroops, fundable, refundable: false });
  const boxAt = (address: string, ...tokens: ReturnType<typeof token>[]) => ({ invoiceId: 1040, payer: PAYER, address, ...(tokens.find((t) => t.fundable) ?? tokens[0]!), tokens });
  const open = async () => {
    fireEvent.click(await screen.findByTestId("pay-mode-external"));
    fireEvent.change(screen.getByTestId("deposit-payer"), { target: { value: PAYER } });
    return screen.findByTestId("deposit-address");
  };

  it("derives the address in the browser once the payer is named, without a memo", async () => {
    const inv = draft();
    const address = await addressOf(inv);
    renderCheckout(inv, null, () => (boxAt(address, token("XLM", "0", "929146430", false))));
    fireEvent.click(await screen.findByTestId("pay-mode-external"));
    expect(screen.queryByTestId("deposit-address")).toBeNull();
    expect((await open()).textContent).toBe(address);
    expect(screen.getByTestId("cli-command").textContent).toBe(
      [
        `stellar contract invoke --id ${XLM_SAC} --source-account <YOUR_TESTNET_ACCOUNT> \\`,
        `  --rpc-url https://soroban-testnet.stellar.org --network-passphrase "Test SDF Network ; September 2015" \\`,
        `  --send=yes -- transfer --from <YOUR_TESTNET_ACCOUNT> --to ${address} --amount 929146430`,
      ].join("\n"),
    );
    expect(screen.getByTestId("sep7-open").getAttribute("href")).not.toMatch(/memo/i);
    expect(screen.getByTestId("deposit-status").textContent).toContain("Waiting for your payment");
  });

  it("locks the payment by itself when the money covers the invoice, exactly once", async () => {
    const inv = draft();
    const address = await addressOf(inv);
    const calls = renderCheckout(inv, null, () => (boxAt(address, token("XLM", "929146430", "929146430", true))));
    await open();
    await screen.findByTestId("reconcile-result");
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => [c.path, c.body])).toEqual([["/api/invoices/1040/fund-from-box", { mode: "already-sent", payer: PAYER }]]);
  });

  it("asks for the token the client picked, and takes whichever one arrives", async () => {
    const inv = draft({ pay_symbol: "EURC", quoted_pay_amount_stroops: "20000000", also_accepts: [{ symbol: "USDC", token: USDC_SAC, quoted_pay_amount_stroops: "21400000", quoted_fx_rate_e7: "10700000" }] });
    const address = await addressOf(inv);
    let arrived = false;
    const calls = renderCheckout(inv, null, () => boxAt(address, token("EURC", "0", "20000000"), token("USDC", arrived ? "21400000" : "0", "21400000", arrived)));
    fireEvent.click(await screen.findByTestId("pay-token-USDC"));
    expect(screen.getByText(/Amount due now/).textContent).toContain("2.14 USDC");
    await open();
    expect(screen.getByTestId("sep7-amount").textContent).toBe("2.14 USDC");
    expect(screen.getByTestId("deposit-note").textContent).toContain("It takes USDC or EURC");
    fireEvent.click(screen.getByTestId("pay-token-EURC"));
    expect(screen.getByTestId("sep7-amount").textContent).toBe("2 EURC");
    expect(screen.getByTestId("deposit-address").textContent).toBe(address);
    arrived = true;
    fireEvent.change(screen.getByTestId("deposit-payer"), { target: { value: "" } });
    fireEvent.change(screen.getByTestId("deposit-payer"), { target: { value: PAYER } });
    await waitFor(() => expect(calls.filter((c) => c.path.endsWith("/fund-from-box")).map((c) => c.body)).toEqual([{ mode: "already-sent", payer: PAYER }]));
    // The test bank sells USDC only, so that way pays this euro invoice in USDC without a new one.
    fireEvent.click(screen.getByTestId("pay-mode-bank"));
    expect(screen.queryByTestId("bank-usdc-only")).toBeNull();
    expect(screen.getByText(/Amount due now/).textContent).toContain("USDC");
  });

  it("says how much is missing after a partial payment", async () => {
    const inv = draft();
    const address = await addressOf(inv);
    const calls = renderCheckout(inv, null, () => (boxAt(address, token("XLM", "900000000", "929146430", false))));
    await open();
    await waitFor(() => expect(screen.getByTestId("deposit-status").textContent).toContain("2.9146430 XLM is still missing"));
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("warns instead of showing an address when the server names a different one", async () => {
    renderCheckout(draft(), null, () => (boxAt(ESCROW, token("XLM", "0", "1", false))));
    await open().catch(() => undefined);
    await screen.findByText(/different deposit address than this browser computed/);
    expect(screen.queryByTestId("deposit-address")).toBeNull();
  });

  it("matches a transfer to the shared W... address through the arbiter", async () => {
    const inv = draft();
    const address = await addressOf(inv);
    const calls = renderCheckout(inv, null, () => (boxAt(address, token("XLM", "0", "929146430", false))));
    await open();
    fireEvent.click(screen.getByTestId("sep7-reconcile"));
    await screen.findByTestId("reconcile-result");
    const sent = calls.find((c) => c.method === "POST")!;
    expect([sent.path, sent.body]).toEqual(["/api/invoices/1040/reconcile", { payer: PAYER, pay: "XLM" }]);
  });

  it("closes the ways to pay when the named website does not list the seller", async () => {
    const inv = draft();
    window.history.replaceState(null, "", `/?invoice=${inv.id}&from=studio.example`);
    let status = "mismatch";
    const calls = mockFetch({
      [`GET /api/invoices/${inv.id}`]: () => makeDetail(inv, { liveQuote: quote(inv.pay_symbol) }),
      "GET /api/quote\\?.*": () => quote(inv.pay_symbol),
      "GET /api/seller-check\\?.*": () => ({ account: inv.creator, domain: "studio.example", status, reason: null }),
    });
    render(
      <ModeProvider>
        <ClientCheckout invoiceId={Number(inv.id)} state={makeState([inv])} wallet={null} onWallet={onWallet} />
      </ModeProvider>,
    );
    expect((await screen.findByTestId("seller-mismatch")).textContent).toContain("Do not pay");
    expect(screen.queryByTestId("pay-options")).toBeNull();
    expect(calls.find((c) => c.path.startsWith("/api/seller-check"))!.path).toContain(`account=${inv.creator}&domain=studio.example`);
    status = "verified";
    fireEvent.click(screen.getByTestId("seller-recheck"));
    expect((await screen.findByTestId("seller-site")).textContent).toContain("studio.example confirms");
    expect(screen.getByTestId("pay-options")).toBeTruthy();
    window.history.replaceState(null, "", "/");
  });

  it("recognises a seller that was paid from this browser, and a changed account", async () => {
    localStorage.clear();
    const inv = { ...draft(), creator: EXTERNAL };
    let current: InvoiceView = inv;
    let site: object = { account: EXTERNAL, domain: null, status: "none", reason: null };
    mockFetch({
      [`GET /api/invoices/${inv.id}`]: () => makeDetail(current, { liveQuote: quote(inv.pay_symbol) }),
      "GET /api/quote\\?.*": () => quote(inv.pay_symbol),
      "GET /api/seller-check\\?.*": () => site,
    });
    const show = () =>
      render(
        <ModeProvider>
          <ClientCheckout invoiceId={Number(inv.id)} state={makeState([current])} wallet={makeWallet()} onWallet={onWallet} />
        </ModeProvider>,
      );
    show();
    await screen.findByTestId("seller-site");
    expect(screen.queryByTestId("seller-history")).toBeNull();
    cleanup();

    // Paid with this browser's own passkey while the studio's website vouched for the account.
    site = { account: EXTERNAL, domain: "studio.example", status: "verified", reason: null };
    current = { ...makeInvoice({ id: "1030", creator: EXTERNAL }), status: "Funded", payer: makeWallet().meta.accountAddress };
    mockFetch({ [`GET /api/invoices/${inv.id}`]: () => makeDetail(current), "GET /api/quote\\?.*": () => quote(), "GET /api/seller-check\\?.*": () => site });
    show();
    await waitFor(() => expect(localStorage.getItem("paidmark.paid-sellers")).toContain("studio.example"));
    cleanup();

    const next = async (creator: string, answer: object): Promise<string | null> => {
      const d = { ...draft(), creator };
      mockFetch({ [`GET /api/invoices/${d.id}`]: () => makeDetail(d, { liveQuote: quote(d.pay_symbol) }), "GET /api/quote\\?.*": () => quote(d.pay_symbol), "GET /api/seller-check\\?.*": () => answer });
      show();
      const text = (await screen.findByTestId("seller-history")).textContent;
      cleanup();
      return text;
    };
    expect(await next(EXTERNAL, site)).toContain("paid this account before (invoice #1030)");
    const OTHER = "GBS4CXNTZZC2IUN64LUMTPNZMUDAQBCA3ETK5NATSYVMV4YZYTUIXA2M";
    expect(await next(OTHER, { account: OTHER, domain: null, status: "none", reason: null })).toContain("ask before you pay");
    expect(await next(OTHER, { account: OTHER, domain: "studio.example", status: "verified", reason: null })).toContain("You paid studio.example before, at another account (GB3KJ...JRMA");
    localStorage.clear();
  });

  it("says when only one price source answers", async () => {
    const inv = draft();
    const state = makeState([inv]);
    state.fx.secondary_eur_fresh = false;
    mockFetch({ [`GET /api/invoices/${inv.id}`]: () => makeDetail(inv, { liveQuote: quote(inv.pay_symbol) }), "GET /api/quote\\?.*": () => quote(inv.pay_symbol) });
    render(
      <ModeProvider>
        <ClientCheckout invoiceId={Number(inv.id)} state={state} wallet={null} onWallet={onWallet} />
      </ModeProvider>,
    );
    expect((await screen.findByTestId("one-price-source")).textContent).toContain("above 1,000 USD");
  });

  it("a USDC invoice's CLI command uses the USDC SAC", async () => {
    const inv = draft({ id: "1041", ...{ pay_symbol: "USDC", pay_token: makeInvoice().pay_token } });
    const address = await addressOf(inv);
    renderCheckout(inv, null, () => (boxAt(address, token("USDC", "0", "107074000", false))));
    await open();
    expect(screen.getByTestId("cli-command").textContent).toContain(`--id ${inv.pay_token} `);
    expect(screen.getByTestId("cli-command").textContent).toContain("--amount 107074000");
  });
});
