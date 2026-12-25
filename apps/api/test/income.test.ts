import { describe, expect, it, vi } from "vitest";
import { DEMO_INCOME_SECRET, Keypair, PaidmarkContractError, incomeOwner, type PaidmarkStellar } from "@paidmark/sdk";
import { IncomeDesk, earned } from "../src/income.js";
import type { BookEntry, TxInfo } from "../src/types.js";

const C = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";
const [ME, STUDIO, OTHER] = [0, 1, 2].map(() => Keypair.random().publicKey()) as [string, string, string];
const receipt = (paidAt: number, mine: number, rest: number, usd: number) => ({
  released_at: String(paidAt),
  payout_amount: String(mine + rest),
  payout_usd_e7: String(usd * 1e7),
  payouts: [
    { recipient: ME, amount: String(mine) },
    { recipient: OTHER, amount: String(rest) },
  ],
});
const entry = (id: number, receipts: object[], payer = OTHER) => ({ invoice: { id: String(id), payer, reference: `Job ${id}` }, receipts }) as unknown as BookEntry;
const PROOF = { minUsdE7: "50000000", since: 1, minPayers: 2, nullifier: "7", purposeHex: "ab".repeat(32), root: "5", proof: { a: "00".repeat(64), b: "00".repeat(128), c: "00".repeat(64) } };

function desk(o: { books?: BookEntry[]; counted?: (number | null)[]; refusal?: string; owner?: string | null } = {}) {
  const relay = vi.fn(async () => ({ returnValue: "4", tx: { txHash: "cd".repeat(32) } as TxInfo }));
  const read = vi.fn(async (_c: string, method: string) => {
    if (method === "check" && o.refusal) throw new PaidmarkContractError(o.refusal);
    if (method === "get_statement") return { value: { min_usd_e7: "50000000", since: "1", min_payers: 2, purpose: PROOF.purposeHex, proved_at: "9" } };
    if (method === "get_owner") return { value: o.owner ?? null };
    if (method === "get_opening") return { value: { root: "5", index: 0, siblings: [], start: "0", payments: [] } };
    return { value: null };
  });
  const chain = { read, readStored: async (_c: string, keys: unknown[]) => keys.map((_, i) => o.counted?.[i] ?? null) } as unknown as PaidmarkStellar;
  const value = vi.fn(async () => undefined);
  return { relay, read, value, desk: new IncomeDesk({ chain, contractId: C, books: async () => o.books ?? [], relay, value, prepare: vi.fn(), studio: STUDIO }) };
}

describe("what an account earned", () => {
  it("is its share of each payment, in dollars", () => {
    expect(earned(entry(1, [receipt(10, 30, 10, 8), receipt(20, 20, 20, 4)]), ME, 0)).toEqual({ usdE7: 80_000_000n, paidAt: 20 });
  });

  it("leaves out what was counted before", () => {
    expect(earned(entry(1, [receipt(10, 30, 10, 8), receipt(20, 20, 20, 4)]), ME, 1)).toEqual({ usdE7: 20_000_000n, paidAt: 20 });
  });

  it("offers only invoices that somebody else paid and that hold something new", async () => {
    const books = [entry(1, [receipt(30, 1, 0, 1)]), entry(2, [receipt(10, 1, 0, 2)]), entry(3, [receipt(5, 1, 0, 3)], ME), entry(4, [])];
    expect((await desk({ books, counted: [1, null] }).desk.account(ME)).countable).toEqual([{ invoiceId: 2, reference: "Job 2", usdE7: "20000000", paidAt: 10 }]);
  });

  it("waits for the value of a payout that was made while there was no price, and asks for it once", async () => {
    const h = desk({ books: [entry(1, [receipt(10, 1, 0, 2), receipt(20, 1, 0, 0), receipt(30, 1, 0, 3)])] });
    const { countable } = await h.desk.account(ME);
    expect(countable).toMatchObject([{ usdE7: "20000000", paidAt: 10 }]);
    await h.desk.account(ME);
    expect(h.value.mock.calls).toEqual([[1]]);
  });

  it("goes into one transaction ten invoices at a time, oldest first", async () => {
    const books = Array.from({ length: 12 }, (_, i) => entry(i + 1, [receipt(100 - i, 1, 0, 1)]));
    const { countable } = await desk({ books }).desk.account(ME);
    expect(countable.map((c) => c.invoiceId)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
  });
});

describe("a proof", () => {
  it("is written to the ledger only after the contract has accepted it", async () => {
    const h = desk();
    expect(await h.desk.prove(PROOF)).toMatchObject({ id: 4, minUsdE7: "50000000", minPayers: 2, txHash: "cd".repeat(32) });
    expect(h.read.mock.calls[0]?.[1]).toBe("check");
  });

  it("costs no transaction when the contract refuses it", async () => {
    const h = desk({ refusal: "HostError: Error(Contract, #65)" });
    const said = await h.desk.check(PROOF);
    expect(said.accepted).toBe(false);
    await expect(h.desk.prove(PROOF)).rejects.toMatchObject({ status: 422, code: said.code });
    expect(h.relay).not.toHaveBeenCalled();
  });
});

it("the sample income is counted once, when somebody first asks for it", async () => {
  const h = desk({ books: [{ ...entry(1, [{ ...receipt(10, 0, 0, 1), payout_amount: "1", payouts: [{ recipient: STUDIO, amount: "1" }] }]) }] });
  const owner = String(incomeOwner(DEMO_INCOME_SECRET));
  await Promise.all([h.desk.opening(owner), h.desk.opening(owner)]);
  await h.desk.opening(owner);
  await h.desk.opening("12345");
  expect(h.relay).toHaveBeenCalledTimes(1);
});
