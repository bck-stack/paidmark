import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  CHAT_NEWS,
  DELIVERY_ATTEMPT_HEADER,
  DEMO_STUDIO,
  DeliveryEngine,
  FileStore,
  DAILY_AFTER_MS,
  GIVE_UP_AFTER_MS,
  HttpStore,
  MemoryStore,
  RETRY_MS,
  deliverySecret,
  endpointProblem,
  isPublicAddress,
  makeSender,
  scopedStore,
  type DeliveryEngineOptions,
  type DeliveryStore,
  type LedgerEvent,
  type SendResult,
} from "../src/delivery.js";
import { DEMO_OFFLINE_MAX_MS, DemoStudio, serveDemoStudio } from "../src/demo-studio.js";
import { WEBHOOK_SIGNATURE_HEADER, verifyPayload } from "../src/webhooks.js";
import { NEWS } from "../src/telegram.js";
import { listen, makeService, postJson } from "./helpers.js";

const KEY = Buffer.from("k".repeat(40));
const URL_A = "https://studio.example.com/hooks?token=private";
const event = (n: number, name: string, data: Record<string, unknown> = {}, invoiceId = 1026): LedgerEvent => ({
  id: `00${n}-0000000001`,
  ledger: n,
  closedAt: "2026-12-24T10:00:00Z",
  txHash: "ab".repeat(32),
  name,
  invoiceId,
  data,
});

/** An engine on a fake clock, with a ledger and a studio's server that the test controls. */
function bench(store: DeliveryStore = new MemoryStore(), ledger: LedgerEvent[] = [], notifyChat?: DeliveryEngineOptions["notifyChat"]) {
  const clock = { now: 1_000_000 };
  const answer: { next: SendResult } = { next: { status: 200, error: null } };
  const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
  const scans: number[] = [];
  const engine = new DeliveryEngine({
    store,
    key: KEY,
    now: () => clock.now,
    log: () => undefined,
    readEvents: async (from) => {
      scans.push(from);
      return { events: ledger.filter((e) => e.ledger >= from), scannedTo: Math.max(from, ...ledger.map((e) => e.ledger)) };
    },
    send: async (url, headers, body) => {
      sent.push({ url, headers, body });
      return answer.next;
    },
    demoUrl: (id) => `http://127.0.0.1:1/webhooks/${id}`,
    notifyChat,
  });
  return { clock, answer, sent, scans, engine, ledger, store };
}
const subscribe = (b: ReturnType<typeof bench>, url = URL_A) => b.engine.subscribe({ invoiceId: 1026, url, fromLedger: 100, milestones: 2 });
const types = (b: ReturnType<typeof bench>) => b.sent.map((s) => JSON.parse(s.body).type);

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) f();
  vi.restoreAllMocks();
});

describe("webhook delivery", () => {
  it("sends every ledger event of the invoice in order, signed with the endpoint's own secret", async () => {
    const b = bench(undefined, [
      event(100, "invoice_created", { quoted_pay_amount_stroops: 5n }),
      event(101, "invoice_funded", { amount: 5n }),
      event(101, "invoice_funded", { amount: 9n }, 1027),
      event(102, "milestone_released", { milestone_index: 0, payout_amount: 2n }),
      event(103, "milestone_released", { milestone_index: 1, payout_amount: 3n }),
    ]);
    const { endpoint, signingSecret } = await subscribe(b);
    b.engine.close();
    await b.engine.tick();
    expect(types(b)).toEqual(["invoice.created", "invoice.funded", "milestone.released", "milestone.released", "invoice.completed"]);
    expect(endpoint).toBe("studio.example.com");
    expect(signingSecret).toMatch(/^whsec_[0-9a-f]{64}$/);
    for (const s of b.sent) {
      expect(s.url).toBe(URL_A);
      expect(verifyPayload(Buffer.from(signingSecret), s.body, s.headers[WEBHOOK_SIGNATURE_HEADER]!)).toBe(true);
      expect(s.headers[DELIVERY_ATTEMPT_HEADER]).toBe("1");
    }
    expect(JSON.parse(b.sent[1]!.body).data).toMatchObject({ invoiceId: 1026, amount: "5", ledger: 101 });
    expect(new Set(b.sent.map((s) => JSON.parse(s.body).id)).size).toBe(5);
    expect(b.engine.status(1026)!.closed).toBe(true);
  });

  it("keeps trying with growing waits while the server is down, holds back later events, and never shows the address or the secret", async () => {
    const b = bench(undefined, [event(100, "invoice_funded"), event(101, "milestone_released", { milestone_index: 0 })]);
    b.answer.next = { status: null, error: "connect ECONNREFUSED" };
    const { signingSecret } = await subscribe(b);
    b.engine.close();
    await b.engine.tick();
    for (const wait of RETRY_MS) {
      b.clock.now += wait - 1;
      const before = b.sent.length;
      await b.engine.tick();
      expect(b.sent.length).toBe(before);
      b.clock.now += 1;
      await b.engine.tick();
      expect(b.sent.length).toBe(before + 1);
    }
    b.engine.close();
    expect(new Set(types(b))).toEqual(new Set(["invoice.funded"]));
    const status = b.engine.status(1026)!;
    expect(status.events[0]).toMatchObject({ attempts: RETRY_MS.length + 1, lastStatus: null, lastError: "connect ECONNREFUSED", deliveredAt: null });
    expect(JSON.stringify(status)).not.toContain("private");
    expect(JSON.stringify(status)).not.toContain(signingSecret);

    b.answer.next = { status: 204, error: null };
    await b.engine.retry(1026);
    expect(types(b).slice(-2)).toEqual(["invoice.funded", "milestone.released"]);
    expect(b.sent.at(-1)!.headers[DELIVERY_ATTEMPT_HEADER]).toBe("1");
  });

  it("asks once a day after three days, so a studio that was away for two weeks still gets everything", async () => {
    const b = bench(undefined, [event(100, "invoice_funded"), event(101, "milestone_released", { milestone_index: 0 })]);
    b.answer.next = { status: 503, error: null };
    await subscribe(b);
    b.engine.close();
    await b.engine.tick();
    b.clock.now += DAILY_AFTER_MS + 1;
    await b.engine.tick();
    const tries = b.sent.length;
    for (let day = 0; day < 11; day++) {
      b.clock.now += 24 * 3_600_000 - 1;
      await b.engine.tick();
      expect(b.sent).toHaveLength(tries + day);
      b.clock.now += 1;
      await b.engine.tick();
      expect(b.sent).toHaveLength(tries + day + 1);
    }
    b.engine.close();
    b.answer.next = { status: 200, error: null };
    b.clock.now += 24 * 3_600_000;
    await b.engine.tick();
    expect(types(b).slice(-2)).toEqual(["invoice.funded", "milestone.released"]);
  });

  describe("after a pause that is longer than the RPC keeps events", () => {
    const state = (status: string, paid: (string | null)[]) => ({
      status,
      milestones: paid.map((payout_amount, milestone_index) => ({ milestone_index, delivered: true, disputed: false, approved: payout_amount !== null, released: payout_amount !== null, payout_amount })),
    });
    /** A second run against a node whose window begins at `oldest`. */
    async function wake(ledger: LedgerEvent[], oldest: number, now: ReturnType<typeof state>) {
      const store = new MemoryStore();
      const first = bench(store, [event(100, "invoice_created")]);
      await subscribe(first);
      first.engine.close();
      await first.engine.tick();
      const sent: { type: string; data: Record<string, unknown> }[] = [];
      const chats: string[] = [];
      const box = { state: now };
      const engine = new DeliveryEngine({
        store,
        key: KEY,
        log: () => undefined,
        readEvents: async (from) => ({ events: ledger.filter((e) => e.ledger >= Math.max(from, oldest)), from: Math.max(from, oldest), scannedTo: 200_000 }),
        readState: async () => box.state,
        send: async (_url, _headers, body) => (sent.push(JSON.parse(body)), { status: 200, error: null }),
        notifyChat: async (_chat, news) => void chats.push(news.type),
      });
      await engine.load();
      return { engine, sent, chats, box, store };
    }

    it("sends the state of the invoice in place of the lost steps, then goes on event by event", async () => {
      const ledger = [event(150, "invoice_funded"), event(160, "milestone_released", { milestone_index: 0 })];
      const b = await wake(ledger, 150_000, state("PartiallyReleased", ["500", null]));
      await b.engine.tick();
      expect(b.sent.map((e) => e.type)).toEqual(["invoice.caught_up"]);
      expect(b.sent[0]!.data).toMatchObject({ invoiceId: 1026, status: "PartiallyReleased", txHash: null, missedAfterLedger: 100, milestones: [{ milestone_index: 0, payout_amount: "500" }, { payout_amount: null }] });
      await b.engine.tick();
      expect(b.sent).toHaveLength(1);

      // The first payout was never counted here, and the invoice still ends at the right moment.
      ledger.push(event(199_999, "milestone_released", { milestone_index: 1 }));
      b.box.state = state("Completed", ["500", "500"]);
      await b.engine.tick();
      expect(b.sent.map((e) => e.type)).toEqual(["invoice.caught_up", "milestone.released", "invoice.completed"]);
      expect(b.engine.status(1026)!.closed).toBe(true);
      b.engine.close();
    });

    it("closes an invoice that ended in the meantime", async () => {
      for (const [status, end] of [["Completed", "invoice.completed"], ["Refunded", "invoice.refunded"]] as const) {
        const b = await wake([], 150_000, state(status, ["500", "500"]));
        await b.engine.tick();
        expect(b.sent.map((e) => e.type)).toEqual(["invoice.caught_up", end]);
        expect(b.engine.status(1026)!.closed).toBe(true);
        b.engine.close();
      }
    });

    it("says nothing of the kind when the node still has every ledger", async () => {
      const b = await wake([event(101, "invoice_funded")], 90, state("Funded", [null, null]));
      await b.engine.tick();
      expect(b.sent.map((e) => e.type)).toEqual(["invoice.funded"]);
      b.engine.close();
    });

    it("tells the chats too", async () => {
      const b = await wake([], 150_000, state("Completed", ["500", "500"]));
      await b.engine.follow({ invoiceId: 1026, chatId: 7, fromLedger: 100, milestones: 2 });
      b.engine.close();
      await b.engine.tick();
      expect(b.chats).toEqual(["invoice.caught_up"]);
    });
  });

  it("stops after a month, and starts again on request", async () => {
    const b = bench(undefined, [event(100, "invoice_funded")]);
    b.answer.next = { status: 500, error: null };
    await subscribe(b);
    b.engine.close();
    await b.engine.tick();
    b.clock.now += GIVE_UP_AFTER_MS + 1;
    await b.engine.tick();
    expect(b.engine.status(1026)!.events[0]).toMatchObject({ stopped: true, nextAttemptAt: null, attempts: 2 });
    await b.engine.tick();
    expect(b.sent).toHaveLength(2);
    b.answer.next = { status: 200, error: null };
    await b.engine.retry(1026);
    expect(b.engine.status(1026)!.events[0]!.deliveredAt).not.toBeNull();
  });

  it("after a restart reads the ledger again: nothing is missed, and what was acknowledged is not sent twice", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deliveries-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "d.json");
    const ledger = [event(100, "invoice_created")];
    const first = bench(new FileStore(file), ledger);
    await subscribe(first);
    first.engine.close();
    await first.engine.tick();
    expect(first.sent).toHaveLength(1);

    // Two payments land on the ledger while this server is off.
    ledger.push(event(140, "invoice_funded"), event(150, "milestone_released", { milestone_index: 0 }));
    const second = bench(new FileStore(file), ledger);
    expect(await second.engine.load()).toBe(1);
    await second.engine.tick();
    expect(second.scans[0]).toBe(100);
    expect(types(second)).toEqual(["invoice.funded", "milestone.released"]);
  });

  it("a write that never reached the store only causes a repeat with the same id", async () => {
    const ledger = [event(100, "invoice_funded")];
    const lossy = new MemoryStore();
    const first = bench(lossy, ledger);
    await subscribe(first);
    first.engine.close();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(lossy, "put").mockRejectedValue(new Error("store away"));
    await first.engine.tick();
    vi.mocked(lossy.put).mockRestore();
    const second = bench(lossy, ledger);
    await second.engine.load();
    await second.engine.tick();
    expect(JSON.parse(second.sent[0]!.body).id).toBe(JSON.parse(first.sent[0]!.body).id);
  });

  it("a server that does not answer holds up only its own invoice", async () => {
    const b = bench(undefined, [event(100, "invoice_funded"), event(101, "invoice_funded", {}, 2000)]);
    let release!: () => void;
    const hang = new Promise<void>((r) => (release = r));
    const got: string[] = [];
    const engine = new DeliveryEngine({
      store: new MemoryStore(),
      key: KEY,
      log: () => undefined,
      readEvents: async () => ({ events: b.ledger, scannedTo: 101 }),
      send: async (url) => {
        if (url.includes("slow")) await hang;
        got.push(url);
        return { status: 200, error: null };
      },
    });
    await engine.subscribe({ invoiceId: 1026, url: "https://slow.example.com/", fromLedger: 100, milestones: 1 });
    await engine.subscribe({ invoiceId: 2000, url: "https://quick.example.com/", fromLedger: 100, milestones: 1 });
    engine.close();
    const round = engine.tick();
    await vi.waitFor(() => expect(got).toEqual(["https://quick.example.com/"]));
    release();
    await round;
    expect(got).toHaveLength(2);
    engine.close();
  });

  it("reports a milestone approved a month later; only a visitor's demo invoice is let go after a week", async () => {
    for (const [url, expected] of [[URL_A, 1], [DEMO_STUDIO, 0]] as const) {
      const b = bench();
      await subscribe(b, url);
      b.engine.close();
      await b.engine.tick();
      b.clock.now += 30 * 24 * 3_600_000;
      b.ledger.push(event(500_000, "milestone_released", { milestone_index: 0 }));
      await b.engine.tick();
      expect(b.sent.length).toBe(expected);
    }
  });

  it("warns only when the ledger cannot be read three times in a row", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const engine = new DeliveryEngine({ store: new MemoryStore(), key: KEY, log: () => undefined, readEvents: async () => Promise.reject(new Error("rpc down")) });
    await engine.subscribe({ invoiceId: 1, url: URL_A, fromLedger: 1, milestones: 1 });
    engine.close();
    await engine.tick();
    await engine.tick();
    expect(warn).not.toHaveBeenCalled();
    await engine.tick();
    expect(warn.mock.calls[0]![0]).toContain("3 in a row");
  });

  it("keeps its own signing key in a file beside the store, and never runs a remote store without a configured one", () => {
    const dir = mkdtempSync(join(tmpdir(), "delivery-"));
    try {
      const file = join(dir, "deep", "delivery.key");
      const a = deliverySecret(undefined, "file", file);
      expect(a).toHaveLength(32);
      expect(deliverySecret(undefined, "file", file).equals(a)).toBe(true);
      expect(deliverySecret("configured-key", "remote", file).toString()).toBe("configured-key");
      expect(() => deliverySecret(undefined, "remote", file)).toThrow("PAIDMARK_WEBHOOK_SECRET");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the remote store sends its token and reports a refusal", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return init.method === "PUT" ? new Response(null, { status: 204 }) : Response.json([{ key: "sub:1", value: { a: 1 } }]);
    }) as unknown as typeof fetch;
    const store = new HttpStore("https://store.example.com/kv", "tok", fetchImpl);
    await store.put("sub:1", { a: 1 });
    expect(await store.list("sub:")).toEqual([{ key: "sub:1", value: { a: 1 } }]);
    expect(calls.map((c) => c.url)).toEqual(["https://store.example.com/kv?key=sub%3A1", "https://store.example.com/kv?prefix=sub%3A"]);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    const refused = new HttpStore("https://store.example.com/kv", "bad", (async () => new Response(null, { status: 401 })) as unknown as typeof fetch);
    await expect(refused.list("sub:")).rejects.toThrow("HTTP 401");
  });

  it("asks once more when the store does not answer, says so, and gives up after the second time", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const store = (answers: (Response | Error)[]) => {
        const sent: unknown[] = [];
        const impl = (async (_url: string, init: RequestInit) => {
          sent.push(init.body);
          const a = answers.shift()!;
          if (a instanceof Error) throw a;
          return a;
        }) as unknown as typeof fetch;
        return { sent, http: new HttpStore("https://store.example.com/kv", "tok", impl) };
      };
      const slow = store([new Error("The operation was aborted due to timeout"), new Response("{}")]);
      await slow.http.put("sub:1", { a: 1 });
      expect(slow.sent).toEqual(['{"a":1}', '{"a":1}']);
      expect(warn.mock.calls).toEqual([["[delivery] the store did not answer, asking again: The operation was aborted due to timeout"]]);

      const down = store([new Response(null, { status: 503 }), new Response(null, { status: 503 })]);
      await expect(down.http.put("sub:1", {})).rejects.toThrow("HTTP 503");
      expect(down.sent).toHaveLength(2);

      const refused = store([new Response(null, { status: 413 })]);
      await expect(refused.http.put("sub:1", {})).rejects.toThrow("HTTP 413");
      expect(refused.sent).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });
});

it("keeps the invoices of two escrow contracts apart", async () => {
  const store = new MemoryStore();
  await scopedStore(store, "CA").put("sub:1", { url: "a" });
  await scopedStore(store, "CB").put("sub:1", { url: "b" });
  expect(await scopedStore(store, "CA").list("sub:")).toEqual([{ key: "sub:1", value: { url: "a" } }]);
});

describe("chats that follow an invoice", () => {
  const at = Date.parse("2026-12-24T10:00:00Z");
  it("hear of a delivery and of money that moves, once, only from the moment they asked, and are forgotten at the end", async () => {
    const told: [number, string][] = [];
    const store = new MemoryStore();
    const b = bench(store, [event(100, "invoice_created"), { ...event(101, "milestone_released", { milestone_index: 0 }), closedAt: "2026-12-24T09:59:00Z" }], async (chat, n) => void told.push([chat, n.type]));
    b.clock.now = at;
    const follow = (chatId: number) => b.engine.follow({ invoiceId: 1026, chatId, fromLedger: 100, milestones: 2 });
    expect(await follow(5)).toBe(true);
    expect(await follow(5)).toBe(true);
    expect(await follow(6)).toBe(true);
    b.engine.close();
    await b.engine.tick();
    expect(told).toEqual([]);
    expect(b.sent).toHaveLength(0);
    expect(b.engine.status(1026)).toBeNull();

    expect(await b.engine.unfollow(6)).toBe(1);
    b.ledger.push(event(102, "milestone_delivered", { milestone_index: 1 }), event(103, "milestone_released", { milestone_index: 1 }));
    await b.engine.tick();
    await b.engine.tick();
    b.engine.close();
    expect(told).toEqual([[5, "milestone.delivered"], [5, "milestone.released"]]);
    expect(((await store.list("sub:"))[0]!.value as { chats: unknown[]; closed: boolean })).toMatchObject({ chats: [], closed: true });
  });

  it("a studio's server and a chat hear of the same invoice, and a chat that refuses holds nobody up", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const b = bench(undefined, [event(101, "milestone_delivered", { milestone_index: 0 })], async () => Promise.reject(new Error("Forbidden")));
    b.clock.now = at;
    await b.engine.follow({ invoiceId: 1026, chatId: 5, fromLedger: 100, milestones: 2 });
    await subscribe(b);
    b.engine.close();
    await b.engine.tick();
    b.engine.close();
    expect(types(b)).toEqual(["milestone.delivered"]);
    expect(console.warn).toHaveBeenCalledOnce();
  });
});

describe("news for a chat", () => {
  it("has words for every step it sends, and sends every step it has words for", () => {
    expect([...CHAT_NEWS].sort()).toEqual(Object.keys(NEWS).sort());
  });
});

describe("where a webhook may go", () => {
  it.each([
    ["http://studio.example.com/", "https://"],
    ["https://user:pw@studio.example.com/", "user name"],
    ["https://studio.example.com:8443/", "standard https port"],
    ["https://127.0.0.1/", "public host name"],
    ["https://[::1]/", "public host name"],
    ["https://2130706433/", "public host name"],
    ["https://localhost/", "public host name"],
    ["https://metadata.google.internal/", "public host name"],
    ["not a url", "full address"],
  ])("refuses %s", (url, why) => expect(endpointProblem(url)).toContain(why));

  it("accepts a public https address", () => expect(endpointProblem("https://studio.example.com/hooks?x=1")).toBeNull());

  it("knows private, local and reserved addresses in IPv4 and IPv6", () => {
    for (const ip of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "172.31.0.1", "192.168.1.1", "100.100.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "64:ff9b::a00:1", "2001:db8::1", "2002:7f00:1::", "nonsense"])
      expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ["1.1.1.1", "172.32.0.1", "2606:4700:4700::1111", "2a00:1450::1"]) expect(isPublicAddress(ip), ip).toBe(true);
  });

  it("checks the address of the connection itself, so a name that points inside the network is not reached", async () => {
    const send = makeSender((_h, _o, cb) => cb(null, [{ address: "1.1.1.1", family: 4 }, { address: "127.0.0.1", family: 4 }]));
    expect(await send("https://studio.example.com/", {}, "{}")).toEqual({ status: null, error: "the host is not a public address" });
  });

  it("does not follow a redirect", async () => {
    let hits = 0;
    const server: Server = createServer((_q, r) => {
      hits++;
      r.writeHead(302, { location: "/elsewhere" }).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanup.push(() => server.close());
    const r = await makeSender()(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {}, "{}");
    expect(r).toEqual({ status: 302, error: null });
    expect(hits).toBe(1);
  });
});

describe("demo studio", () => {
  /** The real path: engine, HTTP to the studio's own server, public API. */
  async function live() {
    const ledger = [event(1, "invoice_created"), event(1, "invoice_funded", { amount: 5n })].map((e, i) => ({ ...e, id: `e${i}` }));
    const store = new MemoryStore();
    let url: (id: number) => string = () => "";
    const engine = new DeliveryEngine({ store, key: KEY, log: () => undefined, readEvents: async () => ({ events: ledger, scannedTo: 1 }), demoUrl: (id) => url(id) });
    const studio = new DemoStudio(store, (id) => engine.secretFor(id, DEMO_STUDIO));
    const served = await serveDemoStudio(studio);
    url = served.url;
    const app = createApp(makeService(), { delivery: engine, demoStudio: studio });
    const { server, base } = await listen(app);
    cleanup.push(() => (engine.close(), served.close(), server.close()));
    const terms = { reference: "Logo", currency: "EUR", amount: "2", pay: "USDC", milestones: [{ label: "Draft", bps: 5000 }, { label: "Final", bps: 5000 }] };
    const status = async () => (await fetch(`${base}/api/invoices/1026/notifications`)).json() as Promise<any>;
    return { ledger, store, engine, studio, served, base, terms, status };
  }

  it("a payment made while the studio is offline reaches it, exactly once, when it is back", async () => {
    const l = await live();
    const created = (await (await postJson(l.base, "/api/invoices/create", { ...l.terms, webhookUrl: DEMO_STUDIO })).json()) as any;
    expect(created.webhook.endpoint).toBe(DEMO_STUDIO);
    await vi.waitFor(async () => expect((await l.status()).studio).toMatchObject({ online: true, started: true, received: 2 }));

    expect((await postJson(l.base, "/api/invoices/1026/studio", { online: false })).status).toBe(200);
    l.ledger.push({ ...event(1, "milestone_released", { milestone_index: 0 }), id: "e9" });
    await l.engine.tick();
    const down = await l.status();
    expect(down.studio).toMatchObject({ online: false, turnedAway: 1, received: 2 });
    expect(down.delivery.events.at(-1)).toMatchObject({ type: "milestone.released", lastStatus: 503, deliveredAt: null });

    const back = (await (await postJson(l.base, "/api/invoices/1026/studio", { online: true })).json()) as any;
    expect(back.studio).toMatchObject({ online: true, received: 3, repeats: 0 });

    // The same event again changes nothing.
    const last = [...((l.store as any).map.get("sub:1026").events as any[])].at(-1);
    const again = await fetch(l.served.url(1026), { method: "POST", headers: { [WEBHOOK_SIGNATURE_HEADER]: "" }, body: last.payloadJson });
    expect(again.status).toBe(401);
    const { signPayload } = await import("../src/webhooks.js");
    const repeat = await fetch(l.served.url(1026), { method: "POST", headers: { [WEBHOOK_SIGNATURE_HEADER]: signPayload(Buffer.from(l.engine.secretFor(1026, DEMO_STUDIO)), last.payloadJson) }, body: last.payloadJson });
    expect(repeat.status).toBe(204);
    expect((await l.status()).studio).toMatchObject({ received: 3, repeats: 1 });
  });

  it("delivers the next milestone by itself after every payment", async () => {
    let open = 0;
    const studio = new DemoStudio(new MemoryStore(), () => "s", Date.now, async () => (open > 1 ? null : { milestoneIndex: open++ }));
    const { signPayload } = await import("../src/webhooks.js");
    const hear = (id: string, type: string, data: object = {}) => {
      const body = JSON.stringify({ id, type, data: { invoiceId: 9, ...data } });
      return studio.receive(9, body, signPayload(Buffer.from("s"), body));
    };
    expect(await hear("a", "invoice.funded")).toBe(204);
    await vi.waitFor(() => expect(studio.status(9).delivered).toEqual([0]));
    expect(await hear("b", "milestone.released", { milestone_index: 0 })).toBe(204);
    await vi.waitFor(() => expect(studio.status(9).delivered).toEqual([0, 1]));
  });

  it("comes back on its own after ten minutes, and remembers its deliveries over a restart", async () => {
    let now = 0;
    const store = new MemoryStore();
    await store.put("studio:7", { offlineUntil: null, turnedAway: 0, repeats: 0, seen: ["a"], started: true, delivered: [1] });
    const studio = new DemoStudio(store, () => "s", () => now);
    await studio.load();
    expect(studio.status(7)).toMatchObject({ delivered: [1], started: true });
    await studio.setOnline(7, false);
    now = DEMO_OFFLINE_MAX_MS - 1;
    expect(studio.status(7).online).toBe(false);
    now++;
    expect(studio.status(7).online).toBe(true);
  });

  it("refuses a private address, answers for invoices without a studio, and says when webhooks are off", async () => {
    const l = await live();
    const bad = await postJson(l.base, "/api/invoices/create", { ...l.terms, webhookUrl: "https://10.0.0.1/" });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(await bad.json())).toContain("public host name");
    expect(await l.status()).toEqual({ delivery: null, studio: null, follow: null });
    expect((await postJson(l.base, "/api/invoices/1026/studio", { online: false })).status).toBe(404);
    const off = await listen(createApp(makeService()));
    cleanup.push(() => off.server.close());
    expect((await postJson(off.base, "/api/invoices/create", { ...l.terms, webhookUrl: DEMO_STUDIO })).status).toBe(409);
    expect((await postJson(off.base, "/api/invoices/create", l.terms)).status).toBe(200);
  });
});
