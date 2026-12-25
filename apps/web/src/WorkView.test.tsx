import { render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ModeProvider } from "./mode";
import { mockFetch } from "./test/fetchMock";
import { makeDetail, makeInvoice } from "./test/fixtures";
import { WorkView } from "./WorkView";

afterEach(() => (vi.useRealTimers(), vi.unstubAllGlobals(), sessionStorage.clear()));

it("without finished work the page says so, asks again and then shows the next one by itself", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const answers = [null, { invoiceId: 1008, account: "C", ticket: "t" }];
  const calls = mockFetch({
    "POST /api/ready": () => ({ ready: answers.shift() ?? null }),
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
  await screen.findByText("Invoice #1008");
  expect(screen.queryByTestId("work-none")).toBeNull();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Your logo is finished.");
  expect(calls.filter((c) => c.path === "/api/ready")).toHaveLength(2);
});
