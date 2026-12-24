import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Notifications, NotifiedEvent } from "../api";
import { ModeProvider } from "../mode";
import { mockFetch } from "../test/fetchMock";
import { TX } from "../test/fixtures";
import { BooksCheck } from "./BooksCheck";
import { StudioServer, tryNote } from "./StudioServer";

const NOW = Date.parse("2026-12-24T10:00:00Z");
const ev = (over: Partial<NotifiedEvent> = {}): NotifiedEvent => ({ id: "evt_1", type: "milestone.released", ledger: 5, txHash: TX, attempts: 1, lastStatus: 204, lastError: null, nextAttemptAt: null, deliveredAt: "2026-12-24T10:00:00Z", stopped: false, ...over });
const down = ev({ attempts: 2, lastStatus: 503, deliveredAt: null, nextAttemptAt: "2026-12-24T10:00:05Z" });
const info = (over: Partial<Notifications> = {}): Notifications => ({
  delivery: { invoiceId: 1050, endpoint: "demo-studio", demo: true, closed: false, events: [ev({ id: "e0", type: "invoice.funded" })] },
  studio: { online: true, backAt: null, turnedAway: 0, received: 1, repeats: 0, started: true, delivered: [], files: [] },
  follow: null,
  ...over,
});
const milestones = [{ label: "Delivery" }, { label: "Sign-off" }];
const show = () =>
  render(
    <ModeProvider>
      <StudioServer invoiceId={1050} milestones={milestones} />
    </ModeProvider>,
  );

describe("StudioServer", () => {
  it("offline payment: the ledger has it, the server does not; back online the file opens", async () => {
    let now = info();
    const offline = info({ delivery: { ...now.delivery!, events: [...now.delivery!.events, down] }, studio: { ...now.studio!, online: false, turnedAway: 2 } });
    const calls = mockFetch({
      "GET /api/invoices/1050/notifications": () => now,
      "POST /api/invoices/1050/studio": (b) => {
        now = (b as { online: boolean }).online ? info({ delivery: { ...now.delivery!, events: [ev({ id: "e0", type: "invoice.funded" }), ev({ attempts: 3 })] }, studio: { ...info().studio!, files: [0] } }) : offline;
        return now;
      },
    });
    show();
    expect((await screen.findByTestId("studio-state")).textContent).toBe("Online");
    expect(screen.getByTestId("studio-file-0").textContent).toContain("Locked");
    fireEvent.click(screen.getByTestId("studio-switch"));
    await waitFor(() => expect(screen.getByTestId("studio-state").textContent).toBe("Offline"));
    expect(screen.getByTestId("studio-note").textContent).toContain("The payment is on Stellar");
    expect(screen.getByTestId("studio-events").textContent).toContain("2 tries, answer 503");
    fireEvent.click(screen.getByTestId("studio-switch"));
    await waitFor(() => expect(screen.getByTestId("studio-file-0").getAttribute("href")).toBe("/api/invoices/1050/studio/files/0"));
    expect(screen.getByTestId("studio-file-1").textContent).toContain("Locked");
    expect(screen.getByTestId("studio-events").textContent).toContain("told after 3 tries");
    expect(screen.getByTestId("studio-note").textContent).toContain("Nothing was lost");
    expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([{ online: false }, { online: true }]);
  });

  it("a studio's own server: no switch and no files, but a way to send again", async () => {
    const own = info({ delivery: { ...info().delivery!, endpoint: "studio.example.com", demo: false, events: [down] }, studio: null });
    const calls = mockFetch({ "GET /api/invoices/1050/notifications": () => own, "POST /api/invoices/1050/notifications/retry": () => own });
    show();
    expect((await screen.findByTestId("studio-server")).textContent).toContain("Server studio.example.com");
    expect(screen.queryByTestId("studio-switch")).toBeNull();
    expect(screen.queryByTestId("studio-files")).toBeNull();
    fireEvent.click(screen.getByTestId("studio-retry"));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/retry"))).toBe(true));
  });

  it("shows nothing for an invoice that reports to no server", async () => {
    const calls = mockFetch({ "GET /api/invoices/1050/notifications": () => ({ delivery: null, studio: null, follow: null }) });
    show();
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(screen.queryByTestId("studio-server")).toBeNull();
  });

  it.each([
    [ev(), "told on the first try"],
    [ev({ attempts: 0, deliveredAt: null }), "sending"],
    [down, "2 tries, answer 503, next in 5 s"],
    [ev({ deliveredAt: null, lastStatus: null, nextAttemptAt: "2026-12-24T10:15:00Z" }), "1 try, no answer, next in 15 min"],
    [ev({ deliveredAt: null, attempts: 80, lastStatus: 500, stopped: true }), "80 tries, answer 500, stopped"],
  ])("says in words what happened (%#)", (e, text) => expect(tryNote(e, NOW)).toBe(text));
});

describe("BooksCheck", () => {
  const token = { token: "C", symbol: "USDC", held: "50000000", tracked: "50000000", balance: "50000000", problems: [] as string[] };
  it.each([
    [true, [], "Adds up"],
    [false, ["the contract owns 1, less than the 2 it owes"], "less than the 2 it owes"],
  ])("shows the result (ok %s)", async (ok, problems, text) => {
    mockFetch({ "GET /api/audit": () => ({ ok, ledger: 6408630, escrow: "C", checks: 217, invoices: [], tokens: [{ ...token, problems }] }) });
    render(
      <ModeProvider>
        <BooksCheck />
      </ModeProvider>,
    );
    fireEvent.click(screen.getByTestId("audit-run"));
    const result = await screen.findByTestId("audit-result");
    expect(result.textContent).toContain(text);
    expect(result.textContent).toContain("217 comparisons");
    expect(result.textContent).toContain("owed 5.0000000, held 5.0000000");
  });
});
