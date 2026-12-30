import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { hexToBytes, sha256HexOf } from "@paidmark/sdk/browser";
import { FIELD, purposeHash, samePurpose } from "@paidmark/sdk/income";
import { ModeProvider } from "./mode";
import { ProofView } from "./ProofView";
import { mockFetch } from "./test/fetchMock";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

it("re-checks the purpose when the #for= fragment changes without a reload", async () => {
  const purposeHex = await sha256HexOf(new TextEncoder().encode("Rent for 12 Oak St"));
  window.history.replaceState(null, "", "/?view=proof&id=7#for=Rent%20for%2012%20Oak%20St");
  mockFetch({
    "GET /api/income/statements/7": () => ({
      id: 7,
      contractId: "CINCOME",
      minUsdE7: "50000000000",
      minPayers: 2,
      since: 1700000000,
      provedAt: 1700003600,
      purposeHex,
    }),
  });
  render(
    <ModeProvider>
      <ProofView id={7} />
    </ModeProvider>,
  );
  await waitFor(() => expect(screen.getByTestId("proof-purpose").textContent).toContain("These words belong to the proof"));
  // The proof fixes a purpose only as a field element, so whoever sends it first cannot change what it says.
  const digest = await purposeHash("Rent for 12 Oak St");
  const value = BigInt(`0x${purposeHex}`);
  const alias = value >= FIELD ? value - FIELD : value + FIELD;
  expect(samePurpose(digest, hexToBytes(alias.toString(16).padStart(64, "0")))).toBe(true);
  expect(samePurpose(digest, hexToBytes((alias ^ 1n).toString(16).padStart(64, "0")))).toBe(false);
  window.location.hash = "#for=Bank%20Loan";
  window.dispatchEvent(new HashChangeEvent("hashchange"));
  await waitFor(() => expect(screen.getByTestId("proof-purpose").textContent).toContain("This proof was made for somebody else"));
  window.location.hash = "";
  window.dispatchEvent(new HashChangeEvent("hashchange"));
  await waitFor(() => expect(screen.getByTestId("proof-purpose").textContent).toContain("does not say who the proof is for"));
});
