import "fake-indexeddb/auto";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEMO_INCOME_SECRET, incomeOwner } from "@paidmark/sdk/income";
import { sha256HexOf } from "@paidmark/sdk/browser";
import { IncomeView } from "./IncomeView";
import { ProofView } from "./ProofView";
import { parseSecretFile, secretFileText, loadIncomeSecret } from "./income/secret";
import { dollars, monthsAgo, parseDollars, purposeOf, proofLink, roundBelow } from "./income/words";
import { ModeProvider } from "./mode";
import { mockFetch } from "./test/fetchMock";
import { MY_PASSKEY, TX, makeWallet } from "./test/fixtures";

const prover = vi.hoisted(() => ({ preloadProver: vi.fn(), loadProver: vi.fn(async (onPart?: (part: number) => void) => (onPart?.(0.5), [])), proveIncome: vi.fn(async () => ({ a: "aa", b: "bb", c: "cc" })) }));
vi.mock("./income/prove", () => prover);
vi.mock("./signer", () => ({ signPrepared: vi.fn(async (p: { requestId: string }) => ({ requestId: p.requestId })) }));

const now = Math.floor(Date.now() / 1000);
const openingOf = (usd: number, payers = 1) => ({ root: "5", index: 0, siblings: Array(16).fill("0"), start: "0", payments: Array.from({ length: payers }, (_, i) => ({ usdE7: String((usd * 1e7) / payers), paidAt: String(now - 60), payer: String(100 + i) })) });
const statement = (body: unknown) => ({ id: 7, provedAt: now, contractId: MY_PASSKEY, ...(body as object) });
const show = (ui: React.ReactNode) => render(<ModeProvider>{ui}</ModeProvider>);
const value = (id: string) => (screen.getByTestId(id) as HTMLInputElement).value;

beforeEach(() => window.history.replaceState(null, "", "/?view=income"));
afterEach(() => vi.unstubAllGlobals());

it("a visitor without an income proves the sample studio's, and cheating is refused", async () => {
  const sample = String(incomeOwner(DEMO_INCOME_SECRET));
  const calls = mockFetch({
    [`GET /api/income/openings/${sample}`]: () => openingOf(1234, 2),
    "POST /api/income/statements": (body) => ({ ...statement(body), txHash: TX }),
    "GET /api/income": () => ({ earners: 3 }),
    "POST /api/income/check": () => ({ accepted: false, reason: "The proof does not show this statement.", code: "InvalidProof" }),
  });
  show(<IncomeView wallet={null} />);
  await screen.findByText("Only you see this: $1,234 in this time.");
  expect(value("income-amount")).toBe("1,200");
  const make = screen.getByTestId("income-make") as HTMLButtonElement;
  expect(make.disabled).toBe(true);
  fireEvent.change(screen.getByTestId("income-purpose"), { target: { value: "Flat 12" } });
  fireEvent.change(screen.getByTestId("income-amount"), { target: { value: "1235" } });
  expect(make.disabled).toBe(true);
  fireEvent.change(screen.getByTestId("income-amount"), { target: { value: "1,000" } });
  expect(screen.getByTestId("income-preview").textContent).toContain("by at least 2 different accounts");
  await waitFor(() => expect(screen.getByTestId("income-preview").textContent).toContain("one of 3 incomes counted here"));
  fireEvent.click(make);
  const link = (await screen.findByTestId("income-open")).getAttribute("href")!;
  expect(link).toBe(`${location.origin}/?view=proof&id=7#for=Flat%2012`);
  const sent = calls.find((c) => c.path === "/api/income/statements")!.body as Record<string, unknown>;
  expect(sent).toMatchObject({ minUsdE7: "10000000000", minPayers: 2, nullifier: expect.stringMatching(/^\d+$/), purposeHex: await sha256HexOf(new TextEncoder().encode("Flat 12")) });
  // Neither the words nor the sum leave the browser.
  expect(JSON.stringify(sent)).not.toContain("Flat");
  expect(JSON.stringify(sent)).not.toContain("12340000000");
  fireEvent.click(screen.getByTestId("income-cheat"));
  expect((await screen.findByTestId("income-cheat-answer")).textContent).toContain("Refused by the contract");
  expect(calls.find((c) => c.path === "/api/income/check")!.body).toMatchObject({ minUsdE7: "10010000000" });
});

it("a freelancer counts paid invoices with one signature, and only the hash of the secret is sent", async () => {
  let owner: string | null = null;
  const calls = mockFetch({
    [`GET /api/income/accounts/${MY_PASSKEY}`]: () => ({ account: MY_PASSKEY, owner, countable: owner ? [] : [{ invoiceId: 1008, reference: "Logo", usdE7: "20000000", paidAt: now }] }),
    [`POST /api/income/accounts/${MY_PASSKEY}/prepare`]: () => ({ requestId: "r", challengeHex32: "00", signer: MY_PASSKEY, action: "income", expiresAtLedger: 1 }),
    "POST /api/income/submit": () => {
      owner = (calls.find((c) => c.path.endsWith("/prepare"))!.body as { owner: string }).owner;
      return { txHash: TX };
    },
    "GET /api/income/openings/\\d+": () => openingOf(2),
  });
  show(<IncomeView wallet={makeWallet()} />);
  expect((await screen.findByTestId("income-count")).textContent).toContain("One paid invoice is not counted yet: $2");
  fireEvent.click(screen.getByTestId("income-count-button"));
  await screen.findByText("Only you see this: $2 in this time.");
  const secret = (await loadIncomeSecret(MY_PASSKEY))!;
  const prepared = calls.find((c) => c.path.endsWith("/prepare"))!.body;
  expect(prepared).toEqual({ owner: String(incomeOwner(secret)), invoices: [1008] });
  expect(calls.some((c) => JSON.stringify(c.body ?? "").includes(String(secret)))).toBe(false);
  expect(screen.getByTestId("income-save")).toBeTruthy();
});

it("without its secret an income asks for the saved file", async () => {
  mockFetch({ "GET /api/income/accounts/C.*": () => ({ account: "CX", owner: "123", countable: [] }) });
  const wallet = makeWallet("CX");
  show(<IncomeView wallet={wallet} />);
  await screen.findByTestId("income-lost");
  const file = { name: "f.json", text: async () => secretFileText("CX", 5n) }; // jsdom files have no text()
  fireEvent.change(screen.getByTestId("income-file"), { target: { files: [file] } });
  await screen.findByText("This file does not open the income of this account.");
});

it("the reader sees for whom the proof was made, and a changed link says so", async () => {
  const purposeHex = await sha256HexOf(new TextEncoder().encode("Flat 12, Ana Lopes"));
  mockFetch({ "GET /api/income/statements/7": () => statement({ minUsdE7: "50000000", since: 1_790_294_400, minPayers: 2, purposeHex }) });
  const open = async (hash: string) => {
    window.history.replaceState(null, "", `/?view=proof&id=7${hash}`);
    const { unmount } = show(<ProofView id={7} />);
    await screen.findByText("Paid at least $5 since 25 September 2026, by at least 2 different accounts.");
    const said = screen.getByTestId("proof-purpose").textContent;
    unmount();
    return said;
  };
  expect(await open("#for=Flat%2012%2C%20Ana%20Lopes")).toContain("For: Flat 12, Ana Lopes");
  expect(await open("#for=Flat%2012%2C%20Ana%20Silva")).toContain("made for somebody else");
  expect(await open("")).toContain("does not say who the proof is for");
});

it("a broken proof link explains itself", async () => {
  show(<ProofView id={null} />);
  await waitFor(() => expect(screen.getByTestId("proof-view").textContent).toContain("Ask for a new one"));
});

it("amounts, dates and links are read and written the same way", () => {
  expect([dollars(12_345_678_900n), dollars(1_050_000n), dollars(0n)]).toEqual(["$1,234.56", "$0.10", "$0"]);
  expect([parseDollars("$1,500"), parseDollars("0"), parseDollars("1.234"), parseDollars("x")]).toEqual([15_000_000_000n, null, null, null]);
  // A comma before one or two digits is a decimal point, never a hundredfold sum.
  expect([parseDollars("10,50"), parseDollars("1,5"), parseDollars("1,234.56"), parseDollars("1,2345")]).toEqual([105_000_000n, 15_000_000n, 12_345_600_000n, null]);
  expect([87n, 1234n, 9n, 0n].map((n) => roundBelow(n * 10_000_000n) / 10_000_000n)).toEqual([80n, 1200n, 9n, 0n]);
  // Three months before 31 May there is no 31 February.
  expect(new Date(monthsAgo(3, new Date("2026-05-31T10:00:00Z")) * 1000).toISOString()).toBe("2026-02-28T00:00:00.000Z");
  expect(purposeOf(new URL(proofLink("https://a.b", 3, "Rent & more #2 äö")).hash)).toBe("Rent & more #2 äö");
});

it("a saved secret opens only the account it belongs to", () => {
  const text = secretFileText("CX", 77n);
  expect(parseSecretFile(text, "CX")).toBe(77n);
  expect(() => parseSecretFile(text, "CY")).toThrow("another account");
  for (const bad of ["{", "null", '{"kind":"paidmark-income","account":"CX","secret":"-1"}']) expect(() => parseSecretFile(bad, "CX")).toThrow("not a Paidmark income file");
});

it("shows the active proving step on screen while making the proof", async () => {
  const sample = String(incomeOwner(DEMO_INCOME_SECRET));
  let finishProof!: (p: { a: string; b: string; c: string }) => void;
  prover.proveIncome.mockImplementationOnce(() => new Promise((r) => (finishProof = r)));
  mockFetch({
    [`GET /api/income/openings/${sample}`]: () => openingOf(1234, 2),
    "POST /api/income/statements": (body) => ({ ...statement(body), txHash: TX }),
    "GET /api/income": () => ({ earners: 3 }),
  });
  show(<IncomeView wallet={null} />);
  await screen.findByText("Only you see this: $1,234 in this time.");
  fireEvent.change(screen.getByTestId("income-purpose"), { target: { value: "Flat 12" } });
  fireEvent.click(screen.getByTestId("income-make"));
  await waitFor(() => expect(screen.getByTestId("income-make").textContent).toBe("Making the proof in this browser"));
  expect(screen.getByTestId("income-steps").querySelector('[aria-current="step"]')?.textContent).toContain("Make the proof in this browser");
  // The label comes first; the prover is called a moment later.
  await waitFor(() => expect(finishProof).toBeTypeOf("function"));
  finishProof({ a: "aa", b: "bb", c: "cc" });
  await screen.findByTestId("income-open");
});
