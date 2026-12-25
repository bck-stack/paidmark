import { describe, expect, it, vi } from "vitest";
import { scValToNative, type BadPiece, type InvokeResult, type xdr } from "@paidmark/sdk";
import { MemoryStore } from "../src/delivery.js";
import { Settlement, type FileDesk } from "../src/settlement.js";
import { HttpError, type MilestoneReviewJson } from "../src/types.js";

const KEY = "5a".repeat(32);
const HOUR = 3_600;
const DAYS = 86_400;
const BAD: BadPiece = { piece: 7, sealed: Uint8Array.of(1), plainHash: new Uint8Array(32), path: [new Uint8Array(32)] };

/** A tiny escrow: one milestone, and the calls a settlement makes. */
function ledger(o: { key?: string | null; bad?: BadPiece | null } = {}) {
  const clock = { secs: 1_000_000 };
  const review = { milestone_index: 0, released: false, awarded_at: "0", opened_at: "0", award_ends_at: "0", file_key: null } as unknown as MilestoneReviewJson;
  const calls: { method: string; args: unknown[] }[] = [];
  const swept: string[] = [];
  const warned: string[] = [];
  const files: FileDesk = { has: async () => true, keyFor: async () => (o.key === undefined ? KEY : o.key), badPiece: async () => o.bad ?? null };
  const store = new MemoryStore();
  const make = () => {
    const s = new Settlement({
      call: async (method, args: xdr.ScVal[]) => {
        calls.push({ method, args: args.map((a) => scValToNative(a) as unknown) });
        if (method === "open_delivery") Object.assign(review, { opened_at: String(clock.secs), award_ends_at: String(clock.secs + HOUR), file_key: KEY });
        if (method === "settle_delivery") {
          const early = calls.at(-1)!.args[2] == null && clock.secs < Number(review.award_ends_at);
          if (early) throw new HttpError(422, "settle_delivery rejected in simulation: CheckTimeRunning", "CheckTimeRunning");
          Object.assign(review, { released: true, awarded_at: "0" });
        }
        if (method === "prove_bad_piece" || method === "reclaim_unopened") Object.assign(review, { awarded_at: "0", released: true });
        return { hash: `${method} tx`, returnValue: method === "settle_delivery" ? { milestone_index: 0 } : "100" } as unknown as InvokeResult;
      },
      reviewOf: async () => [{ ...review }],
      note: vi.fn(),
      onSwept: (kind, id, idx, tx) => void swept.push(`${kind} ${id}/${idx} ${tx}`),
      onChange: () => undefined,
      log: () => undefined,
      warn: (text) => void warned.push(text),
      now: () => clock.secs * 1_000,
    });
    s.files = files;
    return s;
  };
  const award = () => Object.assign(review, { awarded_at: String(clock.secs), award_ends_at: String(clock.secs + 3 * DAYS) });
  return { clock, review, calls, swept, warned, store, make, award, names: () => calls.map((c) => c.method) };
}

describe("after the approval of a locked file", () => {
  it("puts the key on the ledger and pays at once when the client's device has checked the file", async () => {
    const l = ledger();
    const s = l.make();
    await s.follow(1, 0);
    expect(l.calls).toEqual([]);
    l.award();
    await s.follow(1, 0);
    expect(Buffer.from(l.calls[0]!.args[2] as Uint8Array).toString("hex")).toBe(KEY);
    const { receipt } = await s.settle(1, 0, "5c".repeat(32));
    expect(receipt).toMatchObject({ milestone_index: 0 });
    expect(l.names()).toEqual(["open_delivery", "settle_delivery"]);
    await expect(s.settle(1, 0, "5c".repeat(32))).rejects.toMatchObject({ code: "MilestoneAlreadyReleased" });
  });

  it("pays without the client an hour later, also after a restart", async () => {
    const l = ledger();
    const s = l.make();
    await s.load(l.store);
    l.award();
    await s.follow(1, 0);
    await s.sweep();
    l.clock.secs += 1_000;
    const later = l.make();
    await later.load(l.store);
    await later.sweep();
    expect(l.names()).toEqual(["open_delivery"]);
    l.clock.secs += HOUR;
    await later.sweep();
    expect(l.swept).toEqual(["paid 1/0 settle_delivery tx"]);
    await later.sweep();
    expect(l.calls).toHaveLength(2);
    expect(await l.store.list("award:")).toEqual([]);
  });

  it("proves a broken file itself when the client's device stays silent", async () => {
    const l = ledger({ bad: BAD });
    const s = l.make();
    l.award();
    await s.follow(1, 0);
    await s.sweep();
    expect(l.swept).toEqual([]);
    l.clock.secs += 6 * 60;
    await s.sweep();
    expect(l.names()).toEqual(["open_delivery", "prove_bad_piece"]);
    expect(l.swept).toEqual(["returned 1/0 prove_bad_piece tx"]);
  });

  it("brings the money back when the studio never gives its key", async () => {
    const l = ledger({ key: null });
    const s = l.make();
    l.award();
    await s.follow(1, 0);
    await expect(s.settle(1, 0, null)).rejects.toMatchObject({ code: "FileKeyNeeded" });
    await expect(s.claim(1, 0)).rejects.toMatchObject({ code: "FileKeyNeeded" });
    l.clock.secs += 2 * DAYS;
    await s.sweep();
    expect(l.calls).toEqual([]);
    l.clock.secs += DAYS + 60;
    await s.sweep();
    expect(l.swept).toEqual(["returned 1/0 reclaim_unopened tx"]);
  });

  it("a sweep that waited behind the visitor's own request does not do the finished step again", async () => {
    const l = ledger();
    const s = l.make();
    await s.load(l.store);
    l.award();
    let give = (_: string) => {};
    s.files!.keyFor = () => new Promise((done) => (give = done));
    const asked = [s.follow(1, 0), s.settle(1, 0, "5c".repeat(32))];
    await vi.waitFor(async () => expect(await l.store.list("award:")).toHaveLength(1));
    const swept = s.sweep();
    await new Promise((next) => setTimeout(next, 10));
    give(KEY);
    await Promise.all([...asked, swept]);
    expect(l.names()).toEqual(["open_delivery", "settle_delivery"]);
    expect(l.warned).toEqual([]);
  });

  it("opens a file once, however many ask at the same time", async () => {
    const l = ledger();
    const s = l.make();
    l.award();
    await Promise.all([s.follow(1, 0), s.follow(1, 0), s.settle(1, 0, "5c".repeat(32))]);
    expect(l.names()).toEqual(["open_delivery", "settle_delivery"]);
  });
});
