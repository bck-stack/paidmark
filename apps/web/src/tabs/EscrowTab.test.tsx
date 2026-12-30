import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { saveCancelCode, type InvoiceDetail, type InvoiceView } from "../api";
import { ModeProvider } from "../mode";
import { mockFetch } from "../test/fetchMock";
import { API_CREATOR, CONTRACTOR, DEMO_PAYER, MY_PASSKEY, TX, fakeSig, makeDetail, makeInvoice, makeState, makeWallet } from "../test/fixtures";
import { EscrowTab } from "./EscrowTab";

vi.mock("../wallet", () => ({ signChallenge: vi.fn(async () => fakeSig()) }));

const tx = { txHash: TX, ledger: 1, explorerUrl: "x", cpuInstructions: 9, checkAuthCpuInstructions: 4, feeBumped: true, feeSource: "G", feeSponsoredStroops: 1, userFeeStroops: 0 };
const PREPARE_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const now = Math.floor(Date.now() / 1000);

function renderTab(inv: InvoiceView, opts: { detail?: InvoiceDetail; others?: InvoiceView[]; wallet?: boolean } = {}) {
  const all = [inv, ...(opts.others ?? [])];
  const calls = mockFetch({
    "GET /api/invoices/\\d+": (_b, path) => {
      const id = path.split("/").pop();
      const found = all.find((i) => i.id === id)!;
      return found.id === inv.id && opts.detail ? opts.detail : makeDetail(found);
    },
    [`POST /api/invoices/${inv.id}/prepare-cancel`]: () => ({
      requestId: PREPARE_ID,
      prepareId: PREPARE_ID,
      challengeHex32: "22".repeat(32),
      challengeBase64Url: "IiIi",
      signer: inv.creator,
      action: `cancel_invoice(${inv.id})`,
      expiresAtLedger: 1,
    }),
    [`POST /api/invoices/${inv.id}/submit-cancel`]: () => ({ invoiceId: Number(inv.id), txHash: TX, tx, refundedStroops: inv.funded_amount, payer: DEMO_PAYER, status: "Refunded", authorizedBy: "creator-passkey" }),
    [`POST /api/invoices/${inv.id}/settle-dispute`]: () => ({ txHash: TX, tx, receipt: {} }),
    [`POST /api/invoices/${inv.id}/milestones/0/offer/prepare`]: () => ({ requestId: PREPARE_ID, challengeHex32: "33".repeat(32), signer: MY_PASSKEY, action: "offer_split", expiresAtLedger: 1 }),
    [`POST /api/invoices/${inv.id}/milestones/submit`]: () => ({ txHash: TX, tx, result: null }),
    [`POST /api/invoices/${inv.id}/cancel`]: () => ({ invoiceId: Number(inv.id), txHash: TX, tx, refundedStroops: inv.funded_amount, payer: DEMO_PAYER, status: "Refunded", authorizedBy: "relayer-cancel-code" }),
  });
  render(
    <ModeProvider>
      <EscrowTab state={makeState(all)} wallet={opts.wallet === false ? null : makeWallet()} selected={Number(inv.id)} onSelect={vi.fn()} onChanged={vi.fn()} />
    </ModeProvider>,
  );
  return calls;
}

describe("EscrowTab cancel: passkey creator vs relayer cancel code", () => {
  it("an invoice issued by my passkey cancels with my passkey through prepare-cancel and submit-cancel, no cancel code", async () => {
    const inv = makeInvoice({ id: "1031", creator: MY_PASSKEY, reference: "Studio retainer" });
    const calls = renderTab(inv);
    const button = await screen.findByTestId("cancel-passkey-button");
    expect(button.textContent).toBe("Cancel Invoice with my Passkey (0 XLM Fee)");
    expect(screen.getByTestId("invoice-seller").textContent).toContain("Your passkey smart account");
    expect(screen.queryByTestId("cancel-invoice-button")).toBeNull();
    expect(screen.queryByTestId("cancel-code-entry")).toBeNull();
    fireEvent.click(button);
    const confirm = screen.getByTestId("cancel-confirm");
    expect(confirm.textContent).toBe("Yes, sign with my passkey");
    fireEvent.click(confirm);
    const result = await screen.findByTestId("cancel-result");
    expect(result.textContent).toContain("5.34 USDC");
    const paths = calls.filter((c) => c.method === "POST").map((c) => c.path);
    expect(paths).toEqual(["/api/invoices/1031/prepare-cancel", "/api/invoices/1031/submit-cancel"]);
    expect(calls.find((c) => c.path.endsWith("/submit-cancel"))!.body).toMatchObject({ prepareId: PREPARE_ID });
  });

  it("a relayer-issued invoice cancels with the cancel code held in this browser", async () => {
    const inv = makeInvoice({ id: "1032", creator: API_CREATOR });
    saveCancelCode(1032, "a".repeat(32));
    const calls = renderTab(inv);
    const button = await screen.findByTestId("cancel-invoice-button");
    expect(button.textContent).toBe("Cancel unreleased invoice");
    expect(screen.queryByTestId("cancel-passkey-button")).toBeNull();
    expect(screen.getByTestId("invoice-seller").textContent).toContain("Demo relayer (quick demo)");
    fireEvent.click(button);
    fireEvent.click(screen.getByTestId("cancel-confirm"));
    await screen.findByTestId("cancel-result");
    const cancel = calls.find((c) => c.method === "POST")!;
    expect(cancel.path).toBe("/api/invoices/1032/cancel");
    expect(cancel.body).toEqual({ cancelCode: "a".repeat(32) });
  });

  it("a relayer-issued invoice without a code in this browser only offers to paste one", async () => {
    renderTab(makeInvoice({ id: "1033", creator: API_CREATOR }));
    await screen.findByTestId("cancel-code-entry");
    expect(screen.queryByTestId("cancel-invoice-button")).toBeNull();
    expect(screen.queryByTestId("cancel-passkey-button")).toBeNull();
  });

  it("someone else's passkey invoice shows its seller but no cancel action", async () => {
    renderTab(makeInvoice({ id: "1034", creator: CONTRACTOR }));
    expect((await screen.findByTestId("invoice-seller")).textContent).toContain("Passkey smart account");
    expect(screen.queryByTestId("cancel-invoice")).toBeNull();
    expect(screen.queryByTestId("cancel-code-entry")).toBeNull();
  });
});

describe("EscrowTab milestone review and showcase", () => {
  it("shows a delivered milestone in its review window", async () => {
    const inv = makeInvoice({ id: "1035", creator: MY_PASSKEY });
    const detail = makeDetail(inv);
    detail.milestoneReview![0] = { ...detail.milestoneReview![0]!, delivered_at: String(now - 600), review_ends_at: String(now + 7 * 86_400) };
    renderTab(inv, { detail });
    const review = await screen.findByTestId("review-0");
    expect(review.textContent).toContain("Marked delivered by the contractor");
    expect(screen.getByText("In review")).toBeTruthy();
    expect(screen.queryByTestId("review-1")).toBeNull();
    expect(screen.getByTestId("contractor-protection").textContent).toContain("7 days to approve or dispute");
  });

  it("shows a disputed milestone with the arbiter deadline", async () => {
    const inv = makeInvoice({ id: "1036" });
    const detail = makeDetail(inv);
    detail.milestoneReview![1] = {
      ...detail.milestoneReview![1]!,
      delivered_at: String(now - 3 * 86_400),
      review_ends_at: String(now + 4 * 86_400),
      disputed: true,
      disputed_at: String(now - 86_400),
      dispute_timeout_at: String(now + 13 * 86_400),
    };
    renderTab(inv, { detail });
    expect((await screen.findByTestId("review-1")).textContent).toContain("The client disputed this milestone");
    expect(screen.getByText("Disputed")).toBeTruthy();
  });

  it("lets the studio answer the client's split, and anyone settle once the time is over", async () => {
    const inv = makeInvoice({ id: "1037", arbiter: null, splits: [{ recipient: MY_PASSKEY, bps: 10_000 }] });
    const disputedUntil = (at: number) => {
      const detail = makeDetail(inv);
      detail.milestoneReview![0] = { ...detail.milestoneReview![0]!, delivered_at: String(now - 7200), review_ends_at: String(now + 4 * 86_400), disputed: true, disputed_at: String(now - 3600), dispute_timeout_at: String(at), payer_offer: 3000, contractor_offer: null };
      return detail;
    };
    const calls = renderTab(inv, { detail: disputedUntil(now + 86_400) });
    fireEvent.click(await screen.findByTestId("split-accept"));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/milestones/submit"))).toBe(true));
    expect(calls.find((c) => c.path.endsWith("/offer/prepare"))!.body).toEqual({ side: "studio", studioBps: 3000 });
    cleanup();
    const late = renderTab(inv, { detail: disputedUntil(now - 1) });
    fireEvent.click(await screen.findByTestId("settle-0"));
    await waitFor(() => expect(late.some((c) => c.path === "/api/invoices/1037/settle-dispute")).toBe(true));
    expect(screen.queryByTestId("split-talk")).toBeNull();
  });

  it("lets the client answer or offer a split directly from Tab 3 when holding the payer key", async () => {
    const inv = makeInvoice({ id: "1039", payer: MY_PASSKEY, arbiter: null });
    const detail = makeDetail(inv);
    detail.milestoneReview![0] = {
      ...detail.milestoneReview![0]!,
      delivered_at: String(now - 7200),
      review_ends_at: String(now + 4 * 86_400),
      disputed: true,
      disputed_at: String(now - 3600),
      dispute_timeout_at: String(now + 86_400),
      payer_offer: null,
      contractor_offer: 7000,
    };
    const calls = renderTab(inv, { detail });
    fireEvent.click(await screen.findByTestId("split-accept"));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/milestones/submit"))).toBe(true));
    expect(calls.find((c) => c.path.endsWith("/offer/prepare"))!.body).toEqual({ side: "client", studioBps: 7000 });
  });

  it("features both funded showcase invoices: #1003 (XLM) and the USDC showcase", async () => {
    const inv = makeInvoice({ id: "1008" });
    renderTab(inv, { others: [makeInvoice({ id: "1003", pay_symbol: "XLM", reference: "Website Rebuild Phase 2" })] });
    const picker = await screen.findByTestId("showcase-picker");
    expect(screen.getByTestId("showcase-1003").textContent).toBe("#1003 Website Rebuild Phase 2 (XLM)");
    expect(screen.getByTestId("showcase-1008").textContent).toBe("#1008 EU Brand Retainer (USDC)");
    expect(picker.textContent).toContain("Live invoices you can approve now");
    await waitFor(() => expect(screen.getByTestId("milestones")).toBeTruthy());
  });
});

describe("EscrowTab requote", () => {
  const result = { txHash: TX, tx, paySymbol: "USDC", previousPayAmountStroops: "53421048", quotedPayAmountStroops: "56000000", quotedFxRateE7: "11200000" };

  it("the creator's passkey moves an unpaid invoice to the live rate", async () => {
    const inv = makeInvoice({ id: "1041", status: "Draft", creator: MY_PASSKEY, payer: null });
    const calls = mockFetch({
      "GET /api/invoices/1041": () => makeDetail(inv),
      "POST /api/invoices/1041/prepare-requote": () => ({ requestId: PREPARE_ID, prepareId: PREPARE_ID, challengeHex32: "44".repeat(32), challengeBase64Url: "RERE", signer: MY_PASSKEY, action: "requote_invoice(1041)", expiresAtLedger: 1 }),
      "POST /api/invoices/1041/submit-requote": () => ({ ...result, invoiceId: 1041, authorizedBy: "creator-passkey" }),
    });
    render(
      <ModeProvider>
        <EscrowTab state={makeState([inv])} wallet={makeWallet()} selected={1041} onSelect={vi.fn()} onChanged={vi.fn()} />
      </ModeProvider>,
    );
    const button = await screen.findByTestId("requote-button");
    expect(button.textContent).toBe("Update to Live Rate with my Passkey (0 XLM Fee)");
    fireEvent.click(button);
    expect((await screen.findByTestId("requote-result")).textContent).toContain("5.34 to 5.60 USDC");
    expect(calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual(["/api/invoices/1041/prepare-requote", "/api/invoices/1041/submit-requote"]);
  });

  it("is offered only for an unpaid invoice this browser may change", async () => {
    renderTab(makeInvoice({ id: "1042", creator: MY_PASSKEY }));
    await screen.findByTestId("cancel-passkey-button");
    expect(screen.queryByTestId("requote-button")).toBeNull();
  });
});

describe("EscrowTab follows the ledger", () => {
  it("shows a payout the client made meanwhile, without a click", async () => {
    let inv = makeInvoice({ id: "1051", creator: MY_PASSKEY });
    mockFetch({ "GET /api/invoices/1051": () => makeDetail(inv) });
    const tab = () => (
      <ModeProvider>
        <EscrowTab state={makeState([inv])} wallet={makeWallet()} selected={1051} onSelect={vi.fn()} onChanged={vi.fn()} />
      </ModeProvider>
    );
    const view = render(tab());
    await screen.findByTestId("release-0");
    inv = { ...inv, status: "PartiallyReleased", released: inv.released.map((_, i) => i === 0) };
    view.rerender(tab());
    await waitFor(() => expect(screen.queryByTestId("release-0")).toBeNull());
  });

  it("lists my own invoices, and everybody's on request", async () => {
    renderTab(makeInvoice({ id: "1052", creator: MY_PASSKEY }), { others: [makeInvoice({ id: "1053", creator: API_CREATOR, reference: "Somebody else" })] });
    const list = await screen.findByTestId("invoice-list");
    expect(list.textContent).toContain("#1052");
    expect(list.textContent).not.toContain("#1053");
    fireEvent.click(screen.getByTestId("toggle-others"));
    expect(list.textContent).toContain("#1053");
  });
});

describe("EscrowTab release labels", () => {
  it("a demo-payer invoice releases 'as Demo Client' with the server test key", async () => {
    renderTab(makeInvoice({ id: "1037" }));
    const button = await screen.findByTestId("release-0");
    expect(button.textContent).toBe("Approve & Release as Demo Client (Server Test Key, 0 XLM Fee)");
    expect(screen.getByTestId("release-signer-note").textContent).toContain("lives on the server, so the server signs the approval, not your device");
  });

  it("an invoice paid by my passkey releases 'with My Passkey' and signs in this browser", async () => {
    const inv = makeInvoice({ id: "1038", payer: MY_PASSKEY });
    const calls = mockFetch({
      "GET /api/invoices/1038": () => makeDetail(inv),
      "POST /api/invoices/1038/release/prepare": () => ({ requestId: PREPARE_ID, challengeHex32: "33".repeat(32), signer: MY_PASSKEY, action: "release_milestone", expiresAtLedger: 1 }),
      "POST /api/invoices/1038/release/submit": () => ({ txHash: TX, tx, result: { milestone_index: 0 } }),
    });
    render(
      <ModeProvider>
        <EscrowTab state={makeState([inv])} wallet={makeWallet()} selected={1038} onSelect={vi.fn()} onChanged={vi.fn()} />
      </ModeProvider>,
    );
    const button = await screen.findByTestId("release-0");
    expect(button.textContent).toBe("Approve & Release Milestone with My Passkey (0 XLM Fee)");
    expect(screen.getByTestId("release-signer-note").textContent).toContain("no server holds it");
    fireEvent.click(button);
    await screen.findByTestId("release-result");
    expect(calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual(["/api/invoices/1038/release/prepare", "/api/invoices/1038/release/submit"]);
  });
});