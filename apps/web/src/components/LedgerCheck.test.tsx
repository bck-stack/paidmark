import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as sdk from "@paidmark/sdk/browser";
import { makeState } from "../test/fixtures";
import { LedgerCheck } from "./LedgerCheck";

vi.mock("@paidmark/sdk/browser", async (original) => ({ ...(await original<typeof sdk>()), checkProofs: vi.fn(), checkCode: vi.fn() }));

const state = makeState([]);
const proof = (step: number) => ({ step, title: `paidmark-escrow.release_milestone #${step}`, txHash: String(step).repeat(64), ledger: 5 });
state.deployment.proofs = [proof(1), proof(2)] as never;
const check = (step: number, over: Partial<sdk.ProofCheck> = {}): sdk.ProofCheck => ({ step, txHash: String(step).repeat(64), call: "x", transactions: 2, problems: [], unanswered: false, ...over });
const code: sdk.CodeCheck = { name: "paidmark-escrow", recorded: "aa", computed: "aa".repeat(32), instance: "aa", bytes: 51_027, ok: true };
const answers = (...checks: sdk.ProofCheck[]) =>
  vi.mocked(sdk.checkProofs).mockImplementation(async (_read, _d, onChecked) => {
    checks.forEach((c) => onChecked?.(c));
    return checks;
  });

beforeEach(() => {
  vi.mocked(sdk.checkProofs).mockReset();
  vi.mocked(sdk.checkCode).mockReset().mockResolvedValue([code]);
});

describe("LedgerCheck", () => {
  it("asks nobody until the button is pressed, then shows every answer", async () => {
    answers(check(1), check(2));
    render(<LedgerCheck state={state} />);
    expect(sdk.checkProofs).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("ledger-check-run"));
    await waitFor(() => expect(screen.getByTestId("ledger-check-summary").textContent).toMatch(/2 of 2 confirmed.*all 4 transactions as described/));
    expect(screen.getAllByText("Confirmed")).toHaveLength(2);
    expect(screen.getByTestId("ledger-check-code").textContent).toContain("51,027 bytes");
  });

  it("starts by itself on its own page, once", async () => {
    answers(check(1), check(2));
    const { rerender } = render(<LedgerCheck state={state} autoStart />);
    rerender(<LedgerCheck state={{ ...state }} autoStart />);
    await screen.findByText(/all 4 transactions/);
    expect(sdk.checkProofs).toHaveBeenCalledTimes(1);
  });

  it("shows a claim that is not true, and keeps it apart from a server that did not answer", async () => {
    answers(check(1, { problems: ["recorded ledger 5, really 6"] }), check(2, { problems: ["the transaction: Horizon answered HTTP 503"], unanswered: true }));
    render(<LedgerCheck state={state} autoStart />);
    await waitFor(() => expect(screen.getByTestId("ledger-check-summary").textContent).toMatch(/0 of 2 confirmed.*1 not as claimed.*1 without an answer/));
    expect(screen.getByText("Not so")).toBeTruthy();
    expect(screen.getByText("No answer")).toBeTruthy();
    expect(screen.getByText("recorded ledger 5, really 6")).toBeTruthy();
  });

  it("says so when Stellar's server cannot be reached", async () => {
    answers();
    vi.mocked(sdk.checkCode).mockRejectedValue(new TypeError("Failed to fetch"));
    render(<LedgerCheck state={state} autoStart />);
    expect(await screen.findByText(/Stellar's server gave no answer \(Failed to fetch\)/)).toBeTruthy();
  });
});
