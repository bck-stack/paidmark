import { describe, expect, it, vi } from "vitest";
import { bytesToHex, signWithSoftwarePasskey, verifyAssertionLocally } from "@paidmark/sdk";
import { MemoryStore } from "../src/delivery.js";
import { READY_KEEP_MS, READY_LOAN_MS, READY_RENEW_MS, READY_STOCK as STOCK, ReadyDesk, deskKey, type ReadyWork } from "../src/ready-desk.js";

const READY_STOCK = STOCK.sound;
const ALL = STOCK.sound + STOCK.spoiled;
const SECRET = new Uint8Array(32).fill(7);
const VISITOR = { credentialIdHex: "aa".repeat(16), publicKeyHex65: `04${"11".repeat(64)}` };

function desk(over: Partial<ReadyWork> = {}, store = new MemoryStore()) {
  const clock = { at: 1_000_000 };
  let next = 1000;
  const work = {
    make: vi.fn(async (key: { publicKey: Uint8Array }) => ({ id: ++next, account: `account of ${bytesToHex(key.publicKey).slice(0, 12)}` })),
    untouched: vi.fn(async () => true),
    hand: vi.fn(async () => ({ txHash: "f".repeat(64) })),
    ...over,
  };
  const make = () => new ReadyDesk(store, SECRET, "paidmark.example", work as unknown as ReadyWork, () => clock.at);
  return { d: make(), again: make, work, clock, store };
}

describe("ready desk", () => {
  it("fills its stock, lends every invoice to one visitor only, and makes new ones", async () => {
    const { d, work } = desk();
    await d.fill();
    expect([d.stock("sound"), d.stock("spoiled")]).toEqual([STOCK.sound, STOCK.spoiled]);
    const lent = await Promise.all(Array.from({ length: READY_STOCK + 1 }, () => d.lend("paidmark.example")));
    expect(new Set(lent.slice(0, READY_STOCK).map((l) => l!.invoiceId)).size).toBe(READY_STOCK);
    expect(lent[READY_STOCK]).toBeNull();
    await d.fill();
    expect(work.make).toHaveBeenCalledTimes(ALL + READY_STOCK);
    expect(await d.lend("somewhere.else")).toBeNull();
    // An invoice of a dishonest studio is lent only to somebody who asks for one.
    const spoiled = (await d.lend("paidmark.example", "spoiled"))!;
    expect(work.make.mock.calls[spoiled.invoiceId - 1001]![1 as never]).toBe("spoiled");
  });

  it("says when the first invoice is there, and when none could be made", async () => {
    expect(await desk().d.prepared("sound")).toBe(true);
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await desk({ make: vi.fn(async () => Promise.reject(new Error("Testnet is away"))) }).d.prepared("sound")).toBe(false);
    quiet.mockRestore();
  });

  it("gives the account to the visitor with the ticket, once", async () => {
    const { d, work, again } = desk();
    await d.fill();
    const lent = (await d.lend("paidmark.example"))!;
    await expect(d.take(lent.invoiceId, "wrong", VISITOR)).rejects.toMatchObject({ code: "NotYours" });
    const [a, b] = await Promise.all([d.take(lent.invoiceId, lent.ticket, VISITOR), d.take(lent.invoiceId, lent.ticket, VISITOR)]);
    expect(a).toEqual(b);
    expect(a.account).toBe(lent.account);
    expect(work.hand).toHaveBeenCalledTimes(1);
    const other = { ...VISITOR, publicKeyHex65: `04${"22".repeat(64)}` };
    await expect(d.take(lent.invoiceId, lent.ticket, other)).rejects.toMatchObject({ code: "AlreadyTaken" });
    // After a restart the same visitor still gets the same answer, and nobody gets the invoice again.
    const later = again();
    await later.load();
    expect(await later.take(lent.invoiceId, lent.ticket, VISITOR)).toEqual(a);
    expect(work.hand).toHaveBeenCalledTimes(1);
  });

  it("lends an abandoned invoice again only while nobody opened a square of it", async () => {
    const untouched = vi.fn(async (id: number) => id !== 1001);
    const { d, clock, work } = desk({ untouched });
    await d.fill();
    const first = (await d.lend("paidmark.example"))!;
    const second = (await d.lend("paidmark.example"))!;
    await d.fill();
    clock.at += READY_LOAN_MS + 1;
    // No new ones from here on, so the turn of the returned ones comes.
    work.make.mockImplementation(() => new Promise(() => undefined));
    const now = [];
    for (let i = 0; i <= READY_STOCK; i++) now.push(await d.lend("paidmark.example"));
    const ids = now.map((l) => l?.invoiceId);
    expect(first.invoiceId).toBe(1001);
    expect(ids).not.toContain(1001);
    expect(ids).toContain(second.invoiceId);
    await expect(d.take(second.invoiceId, second.ticket, VISITOR)).rejects.toMatchObject({ code: "NotYours" });
  });

  it("looks at the invoices of an earlier run before it lends one, and waits when it gets no answer", async () => {
    const untouched = vi.fn(async (id: number) => id !== 1001);
    const { d, again } = desk({ untouched });
    await d.fill();
    const later = again();
    await later.load();
    untouched.mockRejectedValueOnce(new Error("no answer")).mockRejectedValueOnce(new Error("no answer"));
    expect((await later.lend("paidmark.example"))!.invoiceId).toBe(1003);
    expect((await later.lend("paidmark.example"))!.invoiceId).toBe(1002);
    await later.fill();
    const looked = untouched.mock.calls.length;
    await d.lend("paidmark.example");
    expect(untouched).toHaveBeenCalledTimes(looked);
  });

  it("lends an invoice that nobody had before without asking the ledger, whatever visitors left behind", async () => {
    const untouched = vi.fn(async (id: number) => id !== 1001);
    const { d, clock, again } = desk({ untouched });
    await d.fill();
    for (let i = 0; i < 3; i++) await d.lend("paidmark.example");
    await d.fill();
    clock.at += READY_LOAN_MS + 1;
    // The ledger is silent: a visitor must not wait for the three that came back.
    untouched.mockImplementation(() => new Promise(() => undefined));
    expect((await d.lend("paidmark.example"))!.invoiceId).toBeGreaterThan(1003);
    // Which ones were opened is found out between the visits, and a restart does not ask again.
    untouched.mockImplementation(async (id: number) => id !== 1001);
    const later = again();
    await later.load();
    await later.fill();
    expect(untouched).toHaveBeenCalledWith(1001);
    untouched.mockClear();
    const last = again();
    await last.load();
    await last.fill();
    expect(untouched).toHaveBeenCalledWith(1002);
    expect(untouched).not.toHaveBeenCalledWith(1001);
  });

  it("replaces invoices before they get too old, so the desk is full after days without a visitor", async () => {
    const { d, clock, work } = desk();
    await d.fill();
    await d.fill();
    expect(work.make).toHaveBeenCalledTimes(ALL);
    clock.at += READY_KEEP_MS - READY_RENEW_MS + 1;
    await d.fill();
    expect(work.make).toHaveBeenCalledTimes(2 * ALL);
    clock.at += READY_RENEW_MS;
    expect(d.stock("sound")).toBe(READY_STOCK);
    expect(await d.lend("paidmark.example")).not.toBeNull();
  });

  it("rests after a failure instead of trying again at once", async () => {
    const { d, work, clock } = desk({ make: vi.fn(async () => Promise.reject(new Error("no answer"))) });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await d.fill();
    await d.fill();
    expect(work.make).toHaveBeenCalledTimes(1);
    clock.at += 121_000;
    await d.fill();
    expect(work.make).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("derives a working key from the secret and a seed, and another one for another seed", async () => {
    const [a, same, b] = await Promise.all([deskKey(SECRET, "ab".repeat(16), "paidmark.example"), deskKey(SECRET, "ab".repeat(16), "paidmark.example"), deskKey(SECRET, "cd".repeat(16), "paidmark.example")]);
    expect(bytesToHex(a.publicKey)).toBe(bytesToHex(same.publicKey));
    expect(bytesToHex(a.publicKey)).not.toBe(bytesToHex(b.publicKey));
    const challenge = new Uint8Array(32).fill(3);
    const sig = await signWithSoftwarePasskey(a, challenge);
    expect(await verifyAssertionLocally(a.publicKey, sig)).toBe(true);
  });
});
