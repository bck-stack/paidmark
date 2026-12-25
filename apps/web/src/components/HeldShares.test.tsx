import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ModeProvider } from "../mode";
import { mockFetch } from "../test/fetchMock";
import { makeInvoice } from "../test/fixtures";
import { HeldShares } from "./HeldShares";

const TAX = "GB3KJPLFUYN5VL6R3GU3EGCGVCKFDSD7BEDX42HWG5BWFKB3KQGJJRMA";

it("shows a share the escrow keeps and sends it to its recipient", async () => {
  const inv = makeInvoice();
  const calls = mockFetch({ [`POST /api/invoices/${inv.id}/claim-held-share`]: () => ({ paidStroops: "50000000", txHash: "ab".repeat(32) }) });
  const onPaid = vi.fn();
  render(
    <ModeProvider>
      <HeldShares inv={inv} held={[{ recipient: TAX, amount: "50000000" }]} onPaid={onPaid} />
    </ModeProvider>,
  );
  expect(screen.getByTestId("held-shares").textContent).toContain("5.00 USDC");
  fireEvent.click(screen.getByTestId("claim-held-share"));
  await screen.findByTestId("held-share-paid");
  expect(calls.at(-1)!.body).toEqual({ recipient: TAX });
  expect(onPaid).toHaveBeenCalledOnce();
});

it("stays away when every share was paid", () => {
  const { container } = render(
    <ModeProvider>
      <HeldShares inv={makeInvoice()} held={[]} onPaid={() => undefined} />
    </ModeProvider>,
  );
  expect(container.textContent).toBe("");
});
