import { describe, expect, it } from "vitest";
import { auditEscrow, auditInvoice, readInvoices } from "../src/audit.js";
import type { InvoiceJson, MilestoneReceiptJson } from "../src/deployment.js";
import { PaidmarkContractError } from "../src/errors.js";
import { cursorLedger, readContractEvents } from "../src/events.js";

const at = (ledger: number) => `${(BigInt(ledger) << 32n) - 1n}-4294967295`;

describe("readContractEvents", () => {
  it("goes on through empty pages until the newest ledger", async () => {
    const calls: unknown[] = [];
    // The payment lies 25,000 ledgers after the start: two empty pages come first.
    const pages = [
      { events: [], cursor: at(11_001), latestLedger: 26_050 },
      { events: [], cursor: at(21_001), latestLedger: 26_050 },
      { events: [{ id: "paid" }], cursor: `${BigInt(26_050) << 32n}-0`, latestLedger: 26_050 },
    ];
    const server = { getHealth: async () => ({ oldestLedger: 500, latestLedger: 26_050 }), getEvents: async (q: unknown) => (calls.push(q), pages[calls.length - 1]) } as never;
    const r = await readContractEvents(server, { filters: [], startLedger: 1_000 });
    expect(r).toEqual({ events: [{ id: "paid" }], from: 1_000, scannedTo: 26_050 });
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatchObject({ startLedger: 1_000 });
    expect(calls[2]).toMatchObject({ cursor: at(21_001) });
  });

  it("starts inside the window that the RPC still keeps", async () => {
    let start = 0;
    const server = { getHealth: async () => ({ oldestLedger: 500, latestLedger: 900 }), getEvents: async (q: { startLedger: number }) => ((start = q.startLedger), { events: [], cursor: `${900n << 32n}-0`, latestLedger: 900 }) } as never;
    await readContractEvents(server, { filters: [], startLedger: 3 });
    expect(start).toBe(520);
    expect(cursorLedger("")).toBe(0);
  });
});

const invoice = (over: Partial<InvoiceJson> = {}): InvoiceJson =>
  ({
    id: "1001",
    status: "PartiallyReleased",
    pay_symbol: "USDC",
    pay_token: "CTOKEN",
    milestones: [{ label: "a", bps: 3333 }, { label: "b", bps: 6667 }],
    released: [true, false],
    splits: [{ recipient: "A", bps: 8000 }, { recipient: "B", bps: 2000 }],
    funded_amount: "1001",
    released_amount: "333",
    refunded_amount: "0",
    dates: { early_until: "0", early_bps: 0, due_ts: "0", late_bps: 0 },
    discount_amount: "0",
    late_fee_e7: "0",
    ...over,
  }) as InvoiceJson;
const receipt = (i: number, amount: string, parts: [string, string]): MilestoneReceiptJson =>
  ({ milestone_index: i, payout_amount: amount, payouts: [{ recipient: "A", bps: 8000, amount: parts[0] }, { recipient: "B", bps: 2000, amount: parts[1] }] }) as MilestoneReceiptJson;
const first = receipt(0, "333", ["266", "67"]);
const second = receipt(1, "668", ["534", "134"]);

describe("audit", () => {
  it("accepts correct books, with the last milestone taking the remainder", () => {
    expect(auditInvoice(invoice(), [first]).result).toMatchObject({ held: "668", problems: [] });
    const done = invoice({ status: "Completed", released: [true, true], released_amount: "1001" });
    expect(auditInvoice(done, [first, second]).result).toMatchObject({ held: "0", problems: [] });
  });

  it("follows a milestone that both sides split, and notices when the client's part is missing", () => {
    const books = invoice({ released_amount: "199", refunded_amount: "134" });
    const split = receipt(0, "199", ["159", "40"]);
    expect(auditInvoice(books, [split]).result).toMatchObject({ held: "668", problems: [] });
    expect(auditInvoice(invoice({ released_amount: "199" }), [split]).result.problems.join()).toContain("the splits returned 134");
    const done = invoice({ status: "Completed", released: [true, true], released_amount: "867", refunded_amount: "134" });
    expect(auditInvoice(done, [split, second]).result).toMatchObject({ held: "0", problems: [] });
  });

  it.each([
    ["one stroop too much", invoice({ released_amount: "334" }), [receipt(0, "334", ["267", "67"])], "payout"],
    ["a share sent elsewhere", invoice(), [{ ...first, payouts: [{ ...first.payouts[0]!, recipient: "X" }, first.payouts[1]!] }], "split differs"],
    ["a release without a receipt", invoice(), [], "released total"],
    ["a receipt twice", invoice(), [first, first], "without a matching release"],
    ["money left in a completed invoice", invoice({ status: "Completed" }), [first], "still held"],
  ])("finds %s", (_name, inv, receipts, problem) => {
    expect(auditInvoice(inv, receipts as MilestoneReceiptJson[]).result.problems.join("; ")).toContain(problem);
  });

  const chain = (tracked: string[], balance = "700", unpaid = "0") => {
    let n = 0;
    const read = async (id: string, method: string) => {
      if (method === "list_invoice_ids") return { value: ["1001"] };
      if (method === "get_invoice") return { value: invoice() };
      if (method === "get_receipts") return { value: [first] };
      if (method === "total_held_shares") return { value: unpaid };
      if (method === "tracked_balance") return { value: tracked[Math.min(n++, tracked.length - 1)] };
      if (id === "CTOKEN" && method === "balance") return { value: balance };
      throw new Error(method);
    };
    return { read, latestLedger: async () => ({ sequence: 9, protocolVersion: 30 }) } as never;
  };
  const ESCROW = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

  it("reads many invoices from storage at once and leaves out what does not exist", async () => {
    const asked: number[] = [];
    const readStored = async (_c: string, keys: unknown[]) => {
      asked.push(keys.length);
      return [invoice(), [first], null, null, invoice({ id: "1003", released: [false, false] }), null];
    };
    const read = async (_id: string, method: string) => {
      if (method === "get_invoice") throw new PaidmarkContractError("HostError: Error(Contract, #11)");
      return { value: [] };
    };
    const got = await readInvoices({ ...(chain(["0"]) as object), read, readStored } as never, ESCROW, [1001, 1002, 1003]);
    expect(asked).toEqual([6]);
    expect(got.map((s) => [s.invoice.id, s.receipts.length])).toEqual([[invoice().id, 1], ["1003", 0]]);
  });

  it("asks the contract for an archived invoice, and passes on a network error", async () => {
    const readStored = async () => [null, null];
    expect(await readInvoices({ ...(chain(["0"]) as object), readStored } as never, ESCROW, [1001])).toMatchObject([{ invoice: { id: invoice().id }, receipts: [first] }]);
    const read = async () => {
      throw new Error("no answer");
    };
    await expect(readInvoices({ read, readStored } as never, ESCROW, [1001])).rejects.toThrow("no answer");
  });

  it("compares the sum of all invoices with the contract's balance", async () => {
    // A valid token address is needed to encode the argument.
    const good = chain(["668"]);
    const inv = invoice({ pay_token: ESCROW });
    const wrap = (c: any) => ({ ...c, read: async (id: string, m: string) => (m === "get_invoice" ? { value: inv } : m === "balance" ? c.read("CTOKEN", m) : c.read(id, m)) }) as never;
    expect(await auditEscrow(wrap(good), ESCROW)).toMatchObject({ ok: true, ledger: 9, tokens: [{ held: "668", tracked: "668", balance: "700" }] });
    // A payment between two reads is not an error; a lasting difference is.
    expect((await auditEscrow(wrap(chain(["1", "668"])), ESCROW)).ok).toBe(true);
    expect((await auditEscrow(wrap(chain(["667"])), ESCROW)).ok).toBe(false);
    expect((await auditEscrow(wrap(chain(["668"], "600")), ESCROW)).tokens[0]!.problems[0]).toContain("less than");
    // A share kept for a recipient that could not be paid is still owed.
    expect(await auditEscrow(wrap(chain(["690"], "700", "22")), ESCROW)).toMatchObject({ ok: true, tokens: [{ held: "690" }] });
    expect((await auditEscrow(wrap(chain(["668"], "700", "22")), ESCROW)).ok).toBe(false);
  });
});
