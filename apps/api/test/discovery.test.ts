import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { API_ROUTES } from "../src/discovery.js";
import { WebhookHub } from "../src/webhooks.js";
import { health, listen, makeService, rawGet } from "./helpers.js";

const proofs = Array.from({ length: 11 }, (_, i) => ({
  step: i + 1,
  title: `Proof step ${i + 1}`,
  txHash: (i + 1).toString(16).padStart(2, "0").repeat(32),
}));

const RENDER = { host: "paidmark.onrender.com", "x-forwarded-proto": "https" };

describe("agent and integrator discovery", () => {
  let server: Server;
  let port = 0;
  let hub: WebhookHub;

  beforeAll(async () => {
    hub = new WebhookHub();
    ({ server, port } = await listen(createApp(makeService(), { proofs, webhooks: hub })));
  });

  afterAll(() => {
    server.close();
  });

  it("GET /llms.txt is UTF-8 plain text built from the forwarded https origin", async () => {
    const r = await rawGet(port, "/llms.txt", RENDER);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toBe("text/plain; charset=utf-8");
    const t = r.body;
    expect(t.startsWith("# Paidmark\n")).toBe(true);
    expect(t).toContain("Origin: https://paidmark.onrender.com");
    expect(t).toContain("GET https://paidmark.onrender.com/api/state");
    expect(t).toContain("POST https://paidmark.onrender.com/api/webhooks/verify");
    expect(t).toContain("https://paidmark.onrender.com/.well-known/paidmark.json");
    expect(t).not.toMatch(/localhost|127\.0\.0\.1|http:\/\//);
    for (const id of Object.values(health.contracts)) expect(t).toContain(id);
    for (const name of ["paidmark-fx-guard", "paidmark-account-factory", "paidmark-escrow", "paidmark-passkey-account"]) expect(t).toContain(name);
    expect(t).toContain("@paidmark_bot");
    expect(t).toContain("https://t.me/paidmark_bot");
    expect(t).toContain("- Mini App: https://paidmark.onrender.com/?tg=1 (self-hosted bridge, 0 external scripts)");
    expect(t).toContain("checkout https://paidmark.onrender.com/?invoice=1003&tg=1");
    expect(t).toContain("- Callback buttons: cb:quote:<amount>:<EUR|USD>:<XLM|USDC|EURC>, cb:invoice:<id>, cb:stats, cb:proofs, cb:help");
    expect(t).toContain("GET https://paidmark.onrender.com/api/telegram/status");
    expect(t).toContain("X-Paidmark-Signature-256");
    expect(t).toContain(hub.fingerprint);
    expect(t).toContain("paidmark verify-passkey");
    expect(t).toContain("## Testnet proof transactions (11)");
    for (const p of proofs) expect(t).toContain(p.txHash);
    expect(t).not.toMatch(/[\u2013\u2014]/);
  });

  it("GET /.well-known/paidmark.json is JSON with contracts, routes, webhooks, Telegram, CLI and 11 proofs", async () => {
    const r = await rawGet(port, "/.well-known/paidmark.json", RENDER);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toMatch(/^application\/json/);
    expect(r.headers["access-control-allow-origin"]).toBe("*");
    const j = JSON.parse(r.body);
    expect(j.origin).toBe("https://paidmark.onrender.com");
    expect(j.links).toMatchObject({
      checkout: "https://paidmark.onrender.com/?invoice=1003",
      stats: "https://paidmark.onrender.com/?view=stats",
      recovery: "https://paidmark.onrender.com/recovery",
    });
    expect(j.network.protocolVersion).toBe(30);
    expect(j.contracts).toMatchObject({
      "paidmark-fx-guard": health.contracts.fxGuard,
      "paidmark-account-factory": health.contracts.accountFactory,
      "paidmark-escrow": health.contracts.escrow,
      "paidmark-passkey-account": { wasmHash: health.contracts.passkeyAccountWasmHash },
      reflectorOracle: health.contracts.reflectorOracle,
      nativeXlmSac: health.contracts.nativeXlmSac,
      usdcSac: health.contracts.usdcSac,
    });
    expect(j.api.routes.every((x: { url: string }) => x.url.startsWith("https://paidmark.onrender.com/"))).toBe(true);
    expect(j.api.routes.map((x: { path: string }) => x.path)).toEqual(expect.arrayContaining(["/api/state", "/api/invoices", "/api/webhooks/events", "/api/webhooks/verify", "/api/webhooks/test", "/api/passkey/:accountId", "/api/passkey/recover", "/api/invoices/:id/cancel"]));
    expect(j.webhooks).toMatchObject({ algorithm: "HMAC-SHA256", header: "X-Paidmark-Signature-256", keyFingerprint: hub.fingerprint });
    expect(j.webhooks.eventTypes).toHaveLength(19);
    expect(j.webhooks.subscribe).toContain("webhookUrl");
    expect(j.telegram).toMatchObject({
      handle: "@paidmark_bot",
      url: "https://t.me/paidmark_bot",
      parseMode: "HTML",
      spendsXlm: 0,
      status: "https://paidmark.onrender.com/api/telegram/status",
      miniApp: {
        menuButtonUrl: "https://paidmark.onrender.com/?tg=1",
        checkout: "https://paidmark.onrender.com/?invoice=1003&tg=1",
        receipt: "https://paidmark.onrender.com/?receipt=1001&tg=1",
        stats: "https://paidmark.onrender.com/?view=stats&tg=1",
        proofLedger: "https://paidmark.onrender.com/?tg=1&tab=audit",
        externalScripts: 0,
      },
    });
    expect(j.telegram.callbacks).toContain("cb:stats");
    expect(j.api.routes.map((x: { path: string }) => x.path)).toContain("/api/telegram/status");
    expect(j.cli.commands).toContain("paidmark status");
    expect(j.proofs).toHaveLength(11);
    expect(j.proofs[10]).toMatchObject({ step: 11, txHash: proofs[10]!.txHash, explorerUrl: `https://stellar.expert/explorer/testnet/tx/${proofs[10]!.txHash}` });
  });

  it("treats *.onrender.com as https even without X-Forwarded-Proto", async () => {
    const j = JSON.parse((await rawGet(port, "/.well-known/paidmark.json", { host: "paidmark.onrender.com" })).body);
    expect(j.origin).toBe("https://paidmark.onrender.com");
  });

  it("uses the plain http origin for direct local requests", async () => {
    const j = JSON.parse((await rawGet(port, "/.well-known/paidmark.json", { host: `127.0.0.1:${port}` })).body);
    expect(j.origin).toBe(`http://127.0.0.1:${port}`);
    const t = (await rawGet(port, "/llms.txt", { host: "pay.example.com", "x-forwarded-proto": "https" })).body;
    expect(t).toContain("Origin: https://pay.example.com");
  });

  it("ignores a forged Host header that is not a plain host name", async () => {
    const r = await rawGet(port, "/llms.txt", { host: "evil.example/<script>" });
    expect(r.status).toBe(200);
    expect(r.body).not.toContain("<script>");
    expect(r.body).toContain("Origin: http://127.0.0.1:8788");
  });

  it("names every route the server answers", () => {
    const stack = (createApp(makeService()) as unknown as { router: { stack: { route?: { path: unknown; methods: Record<string, boolean> } }[] } }).router.stack;
    const served = stack
      .flatMap(({ route }) => (route && typeof route.path === "string" ? Object.keys(route.methods).map((m) => `${m.toUpperCase()} ${route.path as string}`) : []))
      // Error reports of the app's own pages, and the page itself.
      .filter((r) => r.includes("/api/") && !r.startsWith("OPTIONS ") && !r.endsWith("/api/client-errors"));
    const listed = new Set(API_ROUTES.map((r) => `${r.method} ${r.path.split("?")[0]}`));
    expect(served.length).toBeGreaterThan(60);
    expect(served.filter((r) => !listed.has(r))).toEqual([]);
  });

  it("trusts exactly one proxy hop for the client IP", async () => {
    const app = createApp(makeService());
    expect(app.get("trust proxy")).toBe(1);
  });
});

describe("discovery lists the USDC showcase and the passkey seller routes", () => {
  let server: Server;
  let port = 0;
  const showcaseInvoices = [
    { invoiceId: 1003, reference: "Website Rebuild Phase 2", expectedStatus: "Funded" },
    { invoiceId: 1008, reference: "EU Brand Retainer (USDC)", expectedStatus: "Funded", payAsset: "USDC" },
  ];

  beforeAll(async () => {
    ({ server, port } = await listen(createApp(makeService(), { proofs, showcaseInvoices })));
  });

  afterAll(() => {
    server.close();
  });

  it("links the USDC showcase checkout and explains passkey vs relayer seller identity", async () => {
    const t = (await rawGet(port, "/llms.txt", RENDER)).body;
    expect(t).toContain("> Your client pays. The file opens.");
    expect(t).toContain("- Client checkout (USDC showcase invoice): https://paidmark.onrender.com/?invoice=1008");
    expect(t).toContain("## Seller identity");
    expect(t).toContain("POST https://paidmark.onrender.com/api/invoices/prepare-create");
    expect(t).toContain("POST https://paidmark.onrender.com/api/invoices/:id/submit-cancel");
    expect(t).toContain("- #1008 EU Brand Retainer (USDC) (USDC, recorded Funded): https://paidmark.onrender.com/?invoice=1008");
    expect(t).not.toMatch(/[\u2013\u2014]/);
    const j = JSON.parse((await rawGet(port, "/.well-known/paidmark.json", RENDER)).body);
    expect(j.links.usdcCheckout).toBe("https://paidmark.onrender.com/?invoice=1008");
    expect(j.showcaseInvoices.map((i: { settlement: string }) => i.settlement)).toEqual(["XLM", "USDC"]);
    expect(j.sellerIdentity.feesPaidBySeller).toBe("0 XLM (FeeBumpTransaction)");
    expect(j.api.routes.map((x: { path: string }) => x.path)).toEqual(
      expect.arrayContaining(["/api/invoices/prepare-create", "/api/invoices/submit-create", "/api/invoices/:id/prepare-cancel", "/api/invoices/:id/submit-cancel"]),
    );
  });
});
