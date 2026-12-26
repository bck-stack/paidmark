import { render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ModeProvider } from "./mode";
import { mockFetch } from "./test/fetchMock";
import { makeDetail, makeInvoice } from "./test/fixtures";
import type { Opening } from "./opening";
import { WorkView } from "./WorkView";

const found = vi.hoisted(() => ({ now: null as Opening | null }));
vi.mock("./opening", async (real) => ({ ...(await real<object>()), useOpening: () => found.now }));

afterEach(() => (vi.useRealTimers(), vi.unstubAllGlobals(), sessionStorage.clear(), (found.now = null)));

it("without finished work the page says so, asks again and then shows the next one by itself", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const answers = [null, { __status: 429, error: "too many requests" }, { invoiceId: 1008, account: "C", ticket: "t" }];
  const calls = mockFetch({
    "POST /api/ready": () => {
      const next = answers.shift() ?? null;
      return next && "__status" in next ? next : { ready: next };
    },
    "GET /api/invoices/1008": () => makeDetail(makeInvoice()),
    "GET /api/invoices/1008/parcels": () => ({ parcels: [] }),
    "POST /api/invoices/1008/release/prepare": () => ({ requestId: "r", challengeHex32: "00".repeat(32), signer: "C", action: "a", expiresAtLedger: 1 }),
  });
  render(
    <ModeProvider>
      <WorkView onWallet={() => undefined} />
    </ModeProvider>,
  );
  await screen.findByTestId("work-none");
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("The studio is finishing your logo.");
  expect(screen.getByTestId("work-start")).toBeTruthy();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(screen.getByTestId("work-none")).toBeTruthy();
  await vi.advanceTimersByTimeAsync(10_000);
  await screen.findByText("Invoice #1008");
  expect(screen.queryByTestId("work-none")).toBeNull();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Your logo is finished.");
  expect(calls.filter((c) => c.path === "/api/ready")).toHaveLength(3);
});

it("a broken file: the money is called back only when the ledger has returned it", async () => {
  window.history.replaceState(null, "", "/?view=work&studio=dishonest");
  mockFetch({
    "POST /api/ready": () => ({ ready: { invoiceId: 1008, account: "C", ticket: "t" } }),
    "GET /api/invoices/1008": () => makeDetail(makeInvoice()),
    "GET /api/invoices/1008/parcels": () => ({ parcels: [] }),
    "POST /api/invoices/1008/release/prepare": () => ({ requestId: "r", challengeHex32: "00".repeat(32), signer: "C", action: "a", expiresAtLedger: 1 }),
  });
  const page = () => (
    <ModeProvider>
      <WorkView onWallet={() => undefined} />
    </ModeProvider>
  );
  const title = () => screen.getByRole("heading", { level: 1 }).textContent;
  found.now = { step: "broken", done: 82, of: 82, file: null, loose: false, badPiece: 81, money: "sending", txHash: null, returnedStroops: null, error: null };
  const { rerender } = render(page());
  await screen.findByText("Invoice #1008");
  expect(title()).toBe("The file is broken. The proof is on its way.");
  expect(screen.getByTestId("work-money").textContent).not.toContain("came back");
  found.now = { ...found.now, money: "returned", txHash: "ab".repeat(32) };
  rerender(page());
  expect(title()).toBe("The file was broken. Your money is back.");
  expect(screen.getByTestId("work-money").textContent).toContain("came back to your account");
  window.history.replaceState(null, "", "/");
});

it("the locked picture stays in its place until the delivery has been read, also after a lost answer", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const invoice = makeDetail(makeInvoice());
  let reads = 0;
  mockFetch({
    "POST /api/ready": () => ({ ready: { invoiceId: 1008, account: "C", ticket: "t" } }),
    "GET /api/invoices/1008": () => ({ ...invoice, milestoneReview: invoice.milestoneReview?.map((r) => ({ ...r, released: false, file_hash: "ab".repeat(32) })) }),
    "GET /api/invoices/1008/parcels": () => (++reads === 1 ? { __status: 502, error: "busy" } : { parcels: [] }),
    "POST /api/invoices/1008/release/prepare": () => ({ requestId: "r", challengeHex32: "00".repeat(32), signer: "C", action: "a", expiresAtLedger: 1 }),
  });
  render(
    <ModeProvider>
      <WorkView onWallet={() => undefined} />
    </ModeProvider>,
  );
  await screen.findByText("Invoice #1008");
  await vi.waitFor(() => expect(reads).toBe(1));
  expect(screen.getByTestId("work-waiting")).toBeTruthy();
  await vi.advanceTimersByTimeAsync(4_100);
  await screen.findByTestId("parcel-none-0");
  expect(reads).toBeGreaterThan(1);
  expect(screen.queryByTestId("work-waiting")).toBeNull();
});

it("does not say the file is open until the device has opened it", async () => {
  const detail = makeDetail(makeInvoice({ status: "Completed", released: [true] }));
  mockFetch({
    "POST /api/ready": () => ({ ready: { invoiceId: 1008, account: "C", ticket: "t" } }),
    "GET /api/invoices/1008": () => ({ ...detail, milestoneReview: detail.milestoneReview?.map((r) => ({ ...r, released: true, file_hash: "ab".repeat(32) })) }),
    "GET /api/invoices/1008/parcels": () => ({ parcels: [] }),
  });
  found.now = { step: "checking", done: 10, of: 40, file: null, loose: false, badPiece: null, money: "nothing", txHash: null, returnedStroops: null, error: null };
  const page = () => (
    <ModeProvider>
      <WorkView onWallet={() => undefined} />
    </ModeProvider>
  );
  const { rerender } = render(page());
  await screen.findByText("Invoice #1008");
  expect(screen.getByRole("heading", { level: 1 }).textContent).not.toBe("The file is open.");
  found.now = { ...found.now, step: "open", done: 40, file: Uint8Array.of(1, 2, 3) };
  rerender(page());
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("The file is open.");
});
