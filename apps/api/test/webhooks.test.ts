import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, fromE7 } from "../src/app.js";
import type { ApiService } from "../src/types.js";
import {
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_MAX_EVENTS,
  WEBHOOK_SIGNATURE_HEADER,
  WebhookHub,
  keyFingerprint,
  signPayload,
  verifyPayload,
  webhookHubFromEnv,
  type WebhookEvent,
} from "../src/webhooks.js";
import { TX_HASH, listen, makeService, postJson } from "./helpers.js";

const SECRET = "whsec_test_0123456789abcdef0123456789abcdef";

/** Flips the lowest bit of one character, keeping the payload printable. */
const tamper = (s: string, at = Math.floor(s.length / 2)): string => s.slice(0, at) + String.fromCharCode(s.charCodeAt(at) ^ 1) + s.slice(at + 1);

describe("HMAC-SHA256 signing", () => {
  const key = Buffer.from("key");

  it("matches the RFC 4231 style reference vector", () => {
    expect(signPayload(key, "The quick brown fox jumps over the lazy dog")).toBe(
      "sha256=f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8",
    );
  });

  it("verifies a valid signature and rejects a 1-byte tampered payload", () => {
    const payload = JSON.stringify({ id: "evt_1", type: "invoice.funded", data: { invoiceId: 1003 } });
    const header = signPayload(key, payload);
    expect(header).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifyPayload(key, payload, header)).toBe(true);
    for (let i = 0; i < payload.length; i += 7) expect(verifyPayload(key, tamper(payload, i), header)).toBe(false);
  });

  it("rejects wrong, truncated, malformed and wrong-key signatures", () => {
    const payload = '{"a":1}';
    const header = signPayload(key, payload);
    const hexPart = header.slice(7);
    expect(verifyPayload(key, payload, `sha256=${tamper(hexPart, 0).replace(/[^0-9a-f]/, "0")}`)).toBe(false);
    expect(verifyPayload(key, payload, `sha256=${"0".repeat(64)}`)).toBe(false);
    expect(verifyPayload(key, payload, header.slice(0, -2))).toBe(false);
    expect(verifyPayload(key, payload, hexPart)).toBe(false);
    expect(verifyPayload(key, payload, `sha1=${hexPart}`)).toBe(false);
    expect(verifyPayload(key, payload, "")).toBe(false);
    expect(verifyPayload(Buffer.from("other"), payload, header)).toBe(false);
    expect(verifyPayload(key, payload, header.toUpperCase().replace("SHA256=", "sha256="))).toBe(true);
  });

  it("publishes only a one-way key fingerprint", () => {
    const hub = new WebhookHub({ secret: SECRET });
    expect(hub.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(hub.fingerprint).toBe(keyFingerprint(Buffer.from(SECRET)));
    expect(JSON.stringify(hub.describe())).not.toContain(SECRET);
    expect(hub.keySource).toBe("env");
  });
});

describe("WebhookHub", () => {
  it("emits events with the documented shape, signed over payloadJson", () => {
    const hub = new WebhookHub({ secret: SECRET, now: () => new Date("2026-12-22T20:00:00.000Z") });
    const e = hub.emit({ eventType: "invoice.created", invoiceId: 1026, summary: "Invoice #1026 created", data: { txHash: TX_HASH } });
    expect(Object.keys(e).sort()).toEqual(["eventType", "id", "invoiceId", "payloadJson", "signatureHeader", "summary", "timestamp"]);
    expect(e.id).toMatch(/^evt_[0-9a-f]{24}$/);
    expect(e.timestamp).toBe("2026-12-22T20:00:00.000Z");
    const body = JSON.parse(e.payloadJson);
    expect(body).toMatchObject({ id: e.id, type: "invoice.created", created: Date.parse("2026-12-22T20:00:00.000Z") / 1000, livemode: false, test: false, data: { invoiceId: 1026, summary: "Invoice #1026 created", txHash: TX_HASH } });
    const expected = createHmac("sha256", SECRET).update(e.payloadJson).digest("hex");
    expect(e.signatureHeader).toBe(`sha256=${expected}`);
    expect(hub.verify(e.payloadJson, e.signatureHeader)).toBe(true);
    expect(e.payloadJson).not.toContain(SECRET);
  });

  it("keeps the latest 50 events, newest first", () => {
    const hub = new WebhookHub();
    for (let i = 1; i <= 60; i++) hub.emit({ eventType: "invoice.funded", invoiceId: i, summary: `#${i}` });
    const recent = hub.recent();
    expect(recent).toHaveLength(WEBHOOK_MAX_EVENTS);
    expect(recent[0]!.invoiceId).toBe(60);
    expect(recent.at(-1)!.invoiceId).toBe(11);
  });

  it("uses a random 32-byte key per process when no secret is set", () => {
    const a = new WebhookHub();
    const b = new WebhookHub();
    expect(a.keySource).toBe("ephemeral");
    expect(a.fingerprint).not.toBe(b.fingerprint);
    const e = a.emit({ eventType: "invoice.funded", invoiceId: 1, summary: "x" });
    expect(b.verify(e.payloadJson, e.signatureHeader)).toBe(false);
  });

  it("refuses secrets shorter than 32 characters", () => {
    expect(() => new WebhookHub({ secret: "short" })).toThrow(/at least 32/);
    const fromEnv = webhookHubFromEnv({ PAIDMARK_WEBHOOK_SECRET: "short" });
    expect(fromEnv.hub.keySource).toBe("ephemeral");
    expect(fromEnv.warnings[0]).toMatch(/shorter than 32/);
    const ok = webhookHubFromEnv({ PAIDMARK_WEBHOOK_SECRET: SECRET });
    expect(ok.hub.keySource).toBe("env");
    expect(ok.warnings).toEqual([]);
    expect(webhookHubFromEnv({}).hub.keySource).toBe("ephemeral");
  });

  it("supports exactly the twenty invoice event types", () => {
    expect(WEBHOOK_EVENT_TYPES).toEqual([
      ...["invoice.created", "invoice.requoted", "invoice.funded", "milestone.released", "invoice.completed", "invoice.refunded", "invoice.reconciled"],
      ...["milestone.delivered", "milestone.disputed", "milestone.dispute_resolved", "milestone.split_offered", "milestone.offer_sealed", "milestone.offers_opened"],
      ...["milestone.awarded", "milestone.opened", "milestone.bad_file", "milestone.never_opened", "invoice.overpayment_returned", "milestone.split", "invoice.caught_up"],
    ]);
  });
});

describe("webhook routes", () => {
  let server: Server;
  let base = "";
  let hub: WebhookHub;
  let completed = false;
  let onlySetAside = false;

  beforeAll(async () => {
    hub = new WebhookHub({ secret: SECRET });
    const service: ApiService = makeService({
      getInvoice: async (id) =>
        ({
          invoice: {
            id: String(id),
            status: completed ? "Completed" : "PartiallyReleased",
            milestones: [{ label: "a", bps: 5000 }, { label: "b", bps: 5000 }],
            released_amount: "2403854309",
            pay_symbol: "XLM",
          },
        }) as never,
      releaseDemo: async () => ({ txHash: TX_HASH, tx: {} as never, ...(onlySetAside ? { receipt: null, awarded: true, confirmSecret: "00".repeat(32) } : { receipt: {} }) }),
      fundDemo: async (id) => {
        if (id === 1999) throw new Error("rpc failure");
        return { txHash: TX_HASH, tx: {} as never, muxedAddress: "WAAA", fundedStroops: "2403854309", lockedRate: "96154172", topUpTxHash: null };
      },
    });
    ({ server, base } = await listen(createApp(service, { webhooks: hub, writeLimitPerMinute: 1000 })));
  });

  afterAll(() => {
    server.close();
  });

  const events = async (): Promise<{ events: WebhookEvent[]; keyFingerprint: string; header: string; algorithm: string; count: number }> =>
    (await fetch(`${base}/api/webhooks/events`)).json();
  const verify = async (payloadJson: string, signatureHeader: string) => {
    const r = await postJson(base, "/api/webhooks/verify", { payloadJson, signatureHeader });
    return { status: r.status, body: await r.json() };
  };

  it("POST /api/webhooks/test emits a signed synthetic invoice.funded event without a transaction", async () => {
    const r = await postJson(base, "/api/webhooks/test");
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.event.eventType).toBe("invoice.funded");
    expect(j.event.invoiceId).toBe(1003);
    expect(j.header).toBe(WEBHOOK_SIGNATURE_HEADER);
    expect(r.headers.get(WEBHOOK_SIGNATURE_HEADER)).toBe(j.event.signatureHeader);
    const body = JSON.parse(j.event.payloadJson);
    expect(body.test).toBe(true);
    expect(body.data.txHash).toBeNull();
    expect(hub.verify(j.event.payloadJson, j.event.signatureHeader)).toBe(true);
    const custom = await (await postJson(base, "/api/webhooks/test", { invoiceId: 1001 })).json();
    expect(custom.event.invoiceId).toBe(1001);
    expect((await postJson(base, "/api/webhooks/test", { invoiceId: "x" })).status).toBe(400);
  });

  it("GET /api/webhooks/events lists recent events with the key fingerprint and header name, never the secret", async () => {
    const r = await fetch(`${base}/api/webhooks/events`);
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).not.toContain(SECRET);
    const j = JSON.parse(text);
    expect(j).toMatchObject({ algorithm: "HMAC-SHA256", header: "X-Paidmark-Signature-256", keySource: "env", keyFingerprint: hub.fingerprint, maxEvents: 50 });
    expect(j.count).toBe(j.events.length);
    expect(j.events[0].eventType).toBe("invoice.funded");
    expect(j.eventTypes).toHaveLength(20);
  });

  it("POST /api/webhooks/verify accepts the exact bytes and rejects a 1-byte tamper or a wrong signature", async () => {
    const [e] = (await events()).events;
    expect((await verify(e!.payloadJson, e!.signatureHeader)).body).toMatchObject({ valid: true, algorithm: "HMAC-SHA256" });
    expect((await verify(tamper(e!.payloadJson), e!.signatureHeader)).body.valid).toBe(false);
    expect((await verify(e!.payloadJson, `sha256=${"a".repeat(64)}`)).body.valid).toBe(false);
    expect((await verify(e!.payloadJson, "not-a-signature")).body.valid).toBe(false);
    const foreign = new WebhookHub().emit({ eventType: "invoice.funded", invoiceId: 1, summary: "x" });
    expect((await verify(foreign.payloadJson, foreign.signatureHeader)).body.valid).toBe(false);
  });

  it("POST /api/webhooks/verify validates its body", async () => {
    expect((await postJson(base, "/api/webhooks/verify", {})).status).toBe(400);
    expect((await postJson(base, "/api/webhooks/verify", { payloadJson: "", signatureHeader: "x" })).status).toBe(400);
    expect((await postJson(base, "/api/webhooks/verify", { payloadJson: "x".repeat(20_000), signatureHeader: "x" })).status).toBe(400);
  });

  const latest = async () => (await events()).events[0]!;
  const expectSigned = (e: WebhookEvent) => expect(hub.verify(e.payloadJson, e.signatureHeader)).toBe(true);

  it("invoice create emits invoice.created", async () => {
    const r = await postJson(base, "/api/invoices/create", { reference: "Logo", currency: "EUR", amount: "250", pay: "XLM", milestones: [{ label: "All", bps: 10000 }] });
    expect(r.status).toBe(200);
    const e = await latest();
    expect(e).toMatchObject({ eventType: "invoice.created", invoiceId: 1026 });
    expect(e.summary).toContain("250 EUR");
    expectSigned(e);
  });

  it("fund-demo emits invoice.funded with decimal amounts", async () => {
    await postJson(base, "/api/invoices/1003/fund-demo");
    const e = await latest();
    expect(e).toMatchObject({ eventType: "invoice.funded", invoiceId: 1003 });
    expect(JSON.parse(e.payloadJson).data).toMatchObject({ fundedAmount: "240.3854309", lockedFxRate: "9.6154172", txHash: TX_HASH });
    expectSigned(e);
  });

  it("an approval that only sets the money aside emits nothing: no payment and no refund has happened", async () => {
    const before = (await events()).count;
    onlySetAside = true;
    const r = await postJson(base, "/api/invoices/1003/release", { milestoneIndex: 0 });
    onlySetAside = false;
    expect(r.status).toBe(200);
    expect((await events()).count).toBe(before);
  });

  it("a release emits milestone.released, and invoice.completed once the last milestone is out", async () => {
    const before = (await events()).count;
    completed = false;
    await postJson(base, "/api/invoices/1003/release", { milestoneIndex: 0 });
    let list = (await events()).events;
    expect(list.length).toBe(before + 1);
    expect(list[0]).toMatchObject({ eventType: "milestone.released", invoiceId: 1003 });
    completed = true;
    await postJson(base, "/api/invoices/1003/release", { milestoneIndex: 1 });
    list = (await events()).events;
    expect(list.slice(0, 2).map((e) => e.eventType)).toEqual(["invoice.completed", "milestone.released"]);
    expect(list[0]!.summary).toContain("all 2 milestones");
    list.slice(0, 2).forEach(expectSigned);
  });

  it("an executed refund emits invoice.refunded; a simulation emits nothing", async () => {
    const before = (await events()).count;
    await postJson(base, "/api/invoices/1003/refund", { execute: false });
    expect((await events()).count).toBe(before);
    await postJson(base, "/api/invoices/1003/refund", { execute: true, cancelCode: "c0".repeat(16) });
    const e = await latest();
    expect(e).toMatchObject({ eventType: "invoice.refunded", invoiceId: 1003 });
    expect(JSON.parse(e.payloadJson).data.refundedAmount).toBe("10");
  });

  it("reconcile emits invoice.reconciled", async () => {
    await postJson(base, "/api/invoices/1006/reconcile", {});
    const e = await latest();
    expect(e).toMatchObject({ eventType: "invoice.reconciled", invoiceId: 1006 });
    expect(JSON.parse(e.payloadJson).data).toMatchObject({ fundingMethod: "DirectReconcile", fundedAmount: "5" });
    expectSigned(e);
  });

  it("a failed mutation emits nothing", async () => {
    const before = (await events()).count;
    expect((await postJson(base, "/api/invoices/1999/fund-demo")).status).toBe(502);
    expect((await events()).count).toBe(before);
  });
});

describe("fromE7", () => {
  it.each([
    ["2403854309", "240.3854309"],
    ["100000000", "10"],
    ["0", "0"],
    ["5", "0.0000005"],
    ["-15000000", "-1.5"],
    ["nope", "nope"],
  ])("%s -> %s", (input, out) => {
    expect(fromE7(input)).toBe(out);
  });
});
