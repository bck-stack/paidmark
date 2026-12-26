import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ModeProvider } from "./mode";
import { ReceiptView } from "./ReceiptView";
import { mockFetch } from "./test/fetchMock";
import { makeDetail, makeInvoice } from "./test/fixtures";

const downloaded = vi.hoisted(() => ({ calls: [] as { name: string; mime: string; body: string }[] }));
vi.mock("./receipts", async (real) => ({
  ...(await real<typeof import("./receipts")>()),
  download: (name: string, mime: string, body: string) => downloaded.calls.push({ name, mime, body }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  downloaded.calls.length = 0;
});

it("offers Print Receipt (with PrintableReceipt) and Download Bookkeeping CSV on /?receipt=<id>", async () => {
  const detail = makeDetail(makeInvoice({ id: "1001", status: "Completed", released: [true] }));
  mockFetch({
    "GET /api/invoices/1001/receipt": () => ({
      version: "paidmark-receipt-v1",
      sha256: "aa".repeat(32),
      canonicalJson: "{}",
      generatedAt: "2026-12-25T00:00:00Z",
      txs: { funding: "11".repeat(32), releases: { "0": "22".repeat(32) } },
      receipt: {
        invoiceId: "1001",
        reference: "Brand sheet",
        escrowContractId: "CESCROW",
        muxedAddress: "WADDR",
        invoiceCurrency: "EUR",
        invoiceAmountE7: "20000000",
        paySymbol: "USDC",
        payer: "CPAYER",
        fundingMethod: "MuxedDeposit",
        fundedLedger: 123,
        fundedStroops: "21400000",
        releasedStroops: "21400000",
        refundedStroops: "0",
        lockedFxRateE7: "10700000",
        lockedPayUsdE7: "21400000",
        status: "Completed",
        milestones: [
          {
            index: 0,
            label: "Delivery",
            bps: 10_000,
            receipt: {
              releasedLedger: 124,
              payoutStroops: "21400000",
              payoutUsdE7: "21400000",
              releasedAt: 1700000000,
              payouts: [{ recipient: "GSTUDIO", bps: 10_000, amount: "21400000" }],
            },
          },
        ],
      },
    }),
    "GET /api/invoices/1001": () => detail,
  });
  const print = vi.spyOn(window, "print").mockImplementation(() => undefined);
  render(
    <ModeProvider>
      <ReceiptView invoiceId={1001} state={null} />
    </ModeProvider>,
  );
  await screen.findByTestId("receipt-view");
  expect(screen.getByTestId("print-receipt")).toBeTruthy();
  fireEvent.click(screen.getByTestId("print-receipt-button"));
  expect(print).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByTestId("download-receipt-csv"));
  await waitFor(() => expect(downloaded.calls).toHaveLength(1));
  expect(downloaded.calls[0]!.name).toBe("paidmark-invoice-1001-bookkeeping.csv");
  expect(downloaded.calls[0]!.mime).toBe("text/csv");
  expect(downloaded.calls[0]!.body).toContain("1001");
});
