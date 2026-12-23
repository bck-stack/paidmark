import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { STATE_CACHE_TTL_MS, SwrCache } from "../src/cache.js";
import type { StateInfo } from "../src/types.js";
import { listen, makeService, postJson, stateOf } from "./helpers.js";

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("SwrCache", () => {
  it("defaults to a 15 second TTL", () => {
    expect(STATE_CACHE_TTL_MS).toBe(15_000);
  });

  it("answers MISS on a cold cache, then HIT within the TTL", async () => {
    let now = 0;
    let n = 0;
    const cache = new SwrCache(async () => ++n, { ttlMs: 15_000, now: () => now });
    expect(await cache.get()).toMatchObject({ value: 1, status: "MISS" });
    now = 14_999;
    expect(await cache.get()).toEqual({ value: 1, status: "HIT", ageMs: 14_999 });
    expect(cache.loads).toBe(1);
  });

  it("serves STALE after the TTL and refreshes once in the background", async () => {
    let now = 0;
    let n = 0;
    const cache = new SwrCache(async () => ++n, { ttlMs: 15_000, now: () => now });
    await cache.get();
    now = 15_000;
    const [a, b] = await Promise.all([cache.get(), cache.get()]);
    expect(a).toMatchObject({ value: 1, status: "STALE" });
    expect(b).toMatchObject({ value: 1, status: "STALE" });
    await tick();
    expect(cache.loads).toBe(2);
    expect(await cache.get()).toMatchObject({ value: 2, status: "HIT" });
  });

  it("deduplicates concurrent cold loads into one", async () => {
    const d = deferred<string>();
    let loads = 0;
    const cache = new SwrCache(() => {
      loads++;
      return d.promise;
    });
    const all = Promise.all(Array.from({ length: 10 }, () => cache.get()));
    d.resolve("state");
    const results = await all;
    expect(loads).toBe(1);
    expect(results.every((r) => r.value === "state" && r.status === "MISS")).toBe(true);
  });

  it("fresh bypasses a valid entry", async () => {
    let n = 0;
    const cache = new SwrCache(async () => ++n);
    await cache.get();
    expect(await cache.get({ fresh: true })).toMatchObject({ value: 2, status: "MISS" });
    expect(await cache.get()).toMatchObject({ value: 2, status: "HIT" });
  });

  it("invalidate() drops the entry and never stores a load that started before it", async () => {
    const first = deferred<string>();
    const loaders = [() => first.promise, async () => "after"];
    const cache = new SwrCache(() => loaders.shift()!());
    const pending = cache.get();
    cache.invalidate();
    first.resolve("before");
    expect((await pending).value).toBe("before");
    expect(cache.peek()).toBeNull();
    expect(await cache.get()).toMatchObject({ value: "after", status: "MISS" });
  });

  it("never serves values older than maxStaleMs", async () => {
    let now = 0;
    let n = 0;
    const cache = new SwrCache(async () => ++n, { ttlMs: 10, maxStaleMs: 100, now: () => now });
    await cache.get();
    now = 100;
    expect(await cache.get()).toMatchObject({ value: 2, status: "MISS" });
  });

  it("keeps the stale value when a background refresh fails and reports the error", async () => {
    let now = 0;
    let fail = false;
    const errors: unknown[] = [];
    const cache = new SwrCache(
      async () => {
        if (fail) throw new Error("rpc down");
        return "ok";
      },
      { ttlMs: 10, now: () => now, onBackgroundError: (e) => errors.push(e) },
    );
    await cache.get();
    fail = true;
    now = 20;
    expect(await cache.get()).toMatchObject({ value: "ok", status: "STALE" });
    await tick();
    expect(errors).toHaveLength(1);
    expect(cache.peek()).toBe("ok");
  });

  it("a failed cold load rejects, is not cached, and the next call retries", async () => {
    let calls = 0;
    const cache = new SwrCache(async () => {
      if (++calls === 1) throw new Error("first fails");
      return "second";
    });
    await expect(cache.get()).rejects.toThrow("first fails");
    expect(await cache.get()).toMatchObject({ value: "second", status: "MISS" });
  });

  it("warm() resolves false instead of rejecting and fills the cache on success", async () => {
    const bad = new SwrCache(async () => {
      throw new Error("x");
    });
    expect(await bad.warm()).toBe(false);
    const good = new SwrCache(async () => "v");
    expect(await good.warm()).toBe(true);
    expect(await good.get()).toMatchObject({ value: "v", status: "HIT" });
  });
});

describe("GET /api/state and /api/invoices caching", () => {
  let server: Server;
  let base = "";
  let loads = 0;
  let failNext = false;

  beforeAll(async () => {
    const service = makeService({
      state: async (): Promise<StateInfo> => {
        loads++;
        if (failNext) {
          failNext = false;
          throw new Error("rpc unavailable");
        }
        // Simulates the multi-second live read of every invoice.
        await new Promise((r) => setTimeout(r, 120));
        return stateOf(loads);
      },
    });
    ({ server, base } = await listen(createApp(service, { writeLimitPerMinute: 1000 })));
  });

  afterAll(() => {
    server.close();
  });

  const state = async (q = "") => {
    const r = await fetch(`${base}/api/state${q}`);
    return { status: r.status, cache: r.headers.get("x-waybill-cache"), body: (await r.json()) as StateInfo };
  };

  it("first visit is a MISS, repeat visits are HITs from memory in under 30 ms", async () => {
    const first = await state("?fresh=1");
    expect(first.status).toBe(200);
    expect(first.cache).toBe("MISS");
    const before = loads;
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const r = await state();
      times.push(performance.now() - t0);
      expect(r.cache).toBe("HIT");
      expect(r.body.ledger.sequence).toBe(first.body.ledger.sequence);
    }
    expect(loads).toBe(before);
    times.sort((a, b) => a - b);
    expect(times[2]).toBeLessThan(30);
  });

  it("?fresh=1 forces a live read", async () => {
    const before = loads;
    const r = await state("?fresh=1");
    expect(r.cache).toBe("MISS");
    expect(loads).toBe(before + 1);
    expect((await state()).cache).toBe("HIT");
  });

  it("concurrent cold requests share one live read", async () => {
    await postJson(base, "/api/invoices/create", {
      reference: "Cache",
      currency: "EUR",
      amount: "10",
      pay: "XLM",
      milestones: [{ label: "All", bps: 10000 }],
    });
    const before = loads;
    const results = await Promise.all(Array.from({ length: 6 }, () => state()));
    expect(loads).toBe(before + 1);
    expect(new Set(results.map((r) => r.body.ledger.sequence)).size).toBe(1);
  });

  it("GET /api/invoices serves the cached invoice list with the cache header", async () => {
    await state();
    const r = await fetch(`${base}/api/invoices`);
    expect(r.status).toBe(200);
    expect(r.headers.get("x-waybill-cache")).toBe("HIT");
    const j = await r.json();
    expect(j.count).toBe(2);
    expect(j.invoices.map((i: { id: string }) => i.id)).toEqual(["1001", "1003"]);
    expect(typeof j.fetchedAt).toBe("string");
    expect((await fetch(`${base}/api/invoices?fresh=1`)).headers.get("x-waybill-cache")).toBe("MISS");
  });

  const invoice = { reference: "Cache", currency: "EUR", amount: "10", pay: "XLM", milestones: [{ label: "All", bps: 10000 }] };
  const sig = { signatureHex64: "11".repeat(64), authenticatorDataHex: "22".repeat(37), clientDataJsonBase64: "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0=" };
  const requestId = "123e4567-e89b-42d3-a456-426614174000";
  it.each([
    ["create", "/api/invoices/create", invoice],
    ["fund-demo", "/api/invoices/1003/fund-demo", undefined],
    ["fund submit", "/api/invoices/1003/fund/submit", { requestId, ...sig }],
    ["release submit", "/api/invoices/1003/release/submit", { requestId, ...sig }],
    ["release", "/api/invoices/1003/release", { milestoneIndex: 0 }],
    ["refund", "/api/invoices/1003/refund", { execute: true, cancelCode: "c0".repeat(16) }],
    ["reconcile", "/api/invoices/1003/reconcile", { mode: "already-sent" }],
    ["passkey deploy", "/api/passkey/deploy", { credentialIdHex: "0102", publicKeyHex65: "04" + "ab".repeat(64) }],
  ])("POST %s invalidates the cache", async (_name, path, body) => {
    await state();
    expect((await state()).cache).toBe("HIT");
    const r = await postJson(base, path, body);
    expect(r.status).toBe(200);
    expect((await state()).cache).toBe("MISS");
    expect((await state()).cache).toBe("HIT");
  });

  it("read-only POSTs (self-test, refund simulation) keep the cache", async () => {
    await state();
    expect((await postJson(base, "/api/self-test")).status).toBe(200);
    expect((await postJson(base, "/api/invoices/1003/refund", { execute: false })).status).toBe(200);
    expect((await state()).cache).toBe("HIT");
  });

  it("rejected request bodies do not reach the service or drop the cache", async () => {
    await state();
    expect((await postJson(base, "/api/invoices/create", { reference: "" })).status).toBe(400);
    expect((await state()).cache).toBe("HIT");
  });

  it("a failed live read answers 502 and is not cached", async () => {
    failNext = true;
    const r = await fetch(`${base}/api/state?fresh=1`);
    expect(r.status).toBe(502);
    expect((await r.json()).code).toBe("UpstreamError");
    expect((await state()).cache).toBe("HIT");
  });
});
