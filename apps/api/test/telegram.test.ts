import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WaybillContractError, deriveInvoiceAddress } from "@waybill/sdk";
import { createApp } from "../src/app.js";
import {
  HELP_TEXT,
  START_TEXT,
  TELEGRAM_MAX_TEXT,
  TelegramBot,
  clampTelegramText,
  parseCommand,
  replyForText,
  telegramConfigFromEnv,
} from "../src/telegram.js";
import { HttpError, type ApiService } from "../src/types.js";

const ESCROW = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";
const G = "GBS4CXNTZZC2IUN64LUMTPNZMUDAQBCA3ETK5NATSYVMV4YZYTUIXA2M";
// Shape-valid fake Bot API token: never a real credential.
const FAKE_TOKEN = "123456789:TEST_fake-token_for_unit_tests_only_x";
const SECRET = "waybill-test-secret_01";

const calls: { name: string; args: unknown[] }[] = [];
const quoteFixture = {
  invoice_currency: "EURC",
  pay_symbol: "XLM",
  invoice_amount_e7: "250000000",
  invoice_usd_e7: "267550000",
  invoice_price_e7: "10702000",
  pay_usd_e7: "1113000",
  fx_rate_e7: "96154172",
  pay_amount_stroops: "2403854309",
  oracle_timestamp: "1797949689",
  ledger_sequence: 6385203,
};

function invoice(id: number, status: string) {
  return {
    id: String(id),
    creator: G,
    payer: status === "Draft" ? null : G,
    reference: `Retainer ${id}`,
    invoice_currency: "EURC",
    invoice_amount_e7: "250000000",
    pay_token: ESCROW,
    pay_symbol: "XLM",
    max_slippage_bps: 150,
    expiry_ts: "1800541689",
    created_at: "1797949689",
    created_ledger: 6385207,
    milestones: [
      { label: "Delivery", bps: 5000 },
      { label: "Sign-off", bps: 5000 },
    ],
    released: status === "Completed" ? [true, true] : [false, false],
    splits: [
      { recipient: G, bps: 8000 },
      { recipient: G, bps: 1500 },
      { recipient: G, bps: 500 },
    ],
    status,
    quoted_pay_amount_stroops: "2403854309",
    quoted_fx_rate_e7: "96154172",
    funded_amount: status === "Draft" ? "0" : "2403854309",
    released_amount: status === "Completed" ? "2403854309" : "0",
    refunded_amount: "0",
    locked_pay_usd_e7: "1113000",
    locked_fx_rate_e7: status === "Draft" ? "0" : "96154172",
    funded_at: "0",
    funded_ledger: 0,
    funding_method: status === "Draft" ? "None" : "MuxedDeposit",
    muxedAddress: deriveInvoiceAddress(ESCROW, id),
  };
}

const rec =
  <T>(name: string, fn: (...a: unknown[]) => T | Promise<T>) =>
  async (...args: unknown[]): Promise<T> => {
    calls.push({ name, args });
    return fn(...args);
  };

const stub = {
  quote: rec("quote", (currency, _amount, pay) => {
    if (currency === "USD" && pay === "USDC") throw new WaybillContractError("HostError: Error(Contract, #17)");
    return { ...quoteFixture, currency, pay_symbol: pay, cpuInstructions: 3_068_081 };
  }),
  getInvoice: rec("getInvoice", (id) => {
    if (id === 404) throw new HttpError(404, "invoice 404 not found", "InvoiceNotFound");
    if (id === 500) throw new Error("socket hang up from soroban-testnet");
    const status = id === 1001 ? "Completed" : id === 1015 ? "Draft" : "Funded";
    return {
      invoice: invoice(id as number, status),
      receipts: status === "Completed" ? [{}, {}] : [],
      liveQuote: status === "Draft" ? quoteFixture : null,
      liveQuoteError: null,
      txs: { funding: status === "Draft" ? null : "8a".repeat(32), releases: {} },
    };
  }),
  stats: rec("stats", () => ({
    algorithm: "SHA-256",
    sha256: "f0".repeat(32),
    snapshot: {
      version: "waybill-stats-v1",
      network: "stellar-testnet",
      ledger: { sequence: 6390123, protocolVersion: 30 },
      contracts: { escrow: ESCROW, accountFactory: ESCROW, fxGuard: ESCROW },
      passkeyAccounts: 9,
      invoices: { total: 16, funded: 9, completed: 6, refunded: 0, milestonesReleased: 13, directReconciliations: 3, nextInvoiceId: "1017", byStatus: {} },
      totalSettledUsdE7: "1234500000",
      escrowBalance: [{ asset: "XLM", token: ESCROW, trackedStroops: "1", heldStroops: "1", unallocatedStroops: "0", strandedStroops: "0", invariantHolds: true }],
      strandedStroops: "0",
      ttl: { entries: 20, minLiveUntilLedger: 7085297, ledgersRemaining: 695174, estimatedExpiry: "2027-02-01T00:00:00Z", status: "OK" },
      reflector: { eurc_usd_e7: "10702000", usdc_usd_e7: "9998000", xlm_usd_e7: "1113000", oldest_timestamp: "1", usdc_depeg_healthy: true, stale: false, fingerprint: "ab".repeat(32) },
    },
    heartbeat: { file: "deployments/live-runs.json", recorded: 15, session: 0, validFingerprints: 15, passing: 15, runs: [] },
    generatedAt: "2026-12-22T20:00:00.000Z",
  })),
  state: rec("state", () => ({
    ledger: { sequence: 6390124, protocolVersion: 30 },
    deployment: {
      proofs: [
        { step: 1, title: "fx-guard.quote_settlement", txHash: "c3".repeat(32), explorerUrl: `https://stellar.expert/explorer/testnet/tx/${"c3".repeat(32)}` },
        { step: 11, title: "passkey-account.verify_assertion_preview", txHash: "73".repeat(32), explorerUrl: "" },
      ],
    },
  })),
} as unknown as ApiService;

const quiet = () => {};
const reply = async (text: string) => (await replyForText(stub, text, quiet)).reply;

beforeEach(() => {
  calls.length = 0;
});

describe("telegram command parsing", () => {
  it("parses commands, bot-name suffixes, case and extra whitespace", () => {
    expect(parseCommand("/start")).toEqual({ command: "start", args: [] });
    expect(parseCommand("  /QUOTE@WaybillBot   250  eur   usdc ")).toEqual({ command: "quote", args: ["250", "eur", "usdc"] });
    expect(parseCommand("/invoice 1003")).toEqual({ command: "invoice", args: ["1003"] });
    expect(parseCommand("hello /stats")).toBeNull();
    expect(parseCommand("/")).toBeNull();
    expect(parseCommand("/bad-name")).toBeNull();
  });

  it("reads the optional env vars, rejects malformed tokens and warns on a token without a secret", () => {
    expect(telegramConfigFromEnv({})).toEqual({ botToken: undefined, webhookSecret: undefined, warnings: [] });
    const ok = telegramConfigFromEnv({ WAYBILL_TELEGRAM_BOT_TOKEN: ` ${FAKE_TOKEN} `, WAYBILL_TELEGRAM_WEBHOOK_SECRET: SECRET });
    expect(ok).toEqual({ botToken: FAKE_TOKEN, webhookSecret: SECRET, warnings: [] });
    const bad = telegramConfigFromEnv({ WAYBILL_TELEGRAM_BOT_TOKEN: "not-a-token", WAYBILL_TELEGRAM_WEBHOOK_SECRET: "has spaces" });
    expect(bad.botToken).toBeUndefined();
    expect(bad.webhookSecret).toBe("has spaces");
    expect(bad.warnings).toHaveLength(2);
    expect(telegramConfigFromEnv({ WAYBILL_TELEGRAM_BOT_TOKEN: FAKE_TOKEN }).warnings[0]).toMatch(/without WAYBILL_TELEGRAM_WEBHOOK_SECRET/);
    expect(JSON.stringify(bad.warnings)).not.toContain("not-a-token");
  });
});

describe("telegram commands", () => {
  it("/start welcomes and lists every command", async () => {
    expect(await reply("/start")).toBe(START_TEXT);
    for (const c of ["/quote", "/invoice", "/stats", "/proofs", "/help"]) expect(START_TEXT).toContain(c);
    expect(calls).toHaveLength(0);
  });

  it("/help lists every command without touching the service", async () => {
    expect(await reply("/help")).toBe(HELP_TEXT);
    for (const c of ["/quote <amount> <EUR|USD> [XLM|USDC]", "/invoice <id>", "/stats", "/proofs"]) expect(HELP_TEXT).toContain(c);
    expect(calls).toHaveLength(0);
  });

  it("/quote forwards amount, currency and the default XLM asset to the live service", async () => {
    const r = await reply("/quote 25 EUR");
    expect(calls).toEqual([{ name: "quote", args: ["EUR", "25", "XLM"] }]);
    expect(r).toContain("25.00 EUR = 240.3854309 XLM");
    expect(r).toContain("1 EUR = 9.6154172 XLM");
    expect(r).toContain("EURC $1.0702, XLM $0.1113");
    expect(r).toContain("Invoice value: $26.75");
    expect(r).toMatch(/Oracle time \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z, ledger 6385203/);
    expect(r).toContain("Payer gas fee: 0 XLM");
  });

  it("/quote accepts USDC, lower case, thousands separators and swapped order", async () => {
    await reply("/quote 2,500 usd xlm");
    await reply("/quote EUR 10000 usdc");
    expect(calls).toEqual([
      { name: "quote", args: ["USD", "2500", "XLM"] },
      { name: "quote", args: ["EUR", "10000", "USDC"] },
    ]);
  });

  it.each([
    ["/quote", /^Usage: \/quote/],
    ["/quote 25", /^Usage: \/quote/],
    ["/quote 25 EUR XLM extra", /^Usage: \/quote/],
    ["/quote abc EUR", /^Amount must be/],
    ["/quote 0 EUR", /^Amount must be/],
    ["/quote 1.123456789 EUR", /^Amount must be/],
    ["/quote 2000000 EUR", /^Amount must be/],
    ["/quote 25 GBP", /^Invoice currency must be EUR or USD/],
    ["/quote 25 EUR BTC", /^Settlement asset must be XLM or USDC/],
  ])("%s is rejected before any chain read", async (text, expected) => {
    expect(await reply(text)).toMatch(expected);
    expect(calls).toHaveLength(0);
  });

  it("/quote reports contract errors by name", async () => {
    expect(await reply("/quote 25 USD USDC")).toBe("/quote failed: contract error StablecoinDepegged (#17)");
  });

  it("/invoice <id> shows a funded invoice with its W... address, milestones, split and funding tx", async () => {
    const r = await reply("/invoice 1003");
    expect(calls).toEqual([{ name: "getInvoice", args: [1003] }]);
    expect(r).toContain("Invoice #1003: Funded");
    expect(r).toContain("Amount: 25.00 EUR, settled in XLM");
    expect(r).toContain("Funded: 240.3854309 XLM via MuxedDeposit at 1 EUR = 9.6154172 XLM");
    expect(r).toContain("Milestones released: 0 of 2");
    expect(r).toContain("1. Delivery (50%)");
    expect(r).toContain("Split: 80% / 15% / 5% across 3 recipients");
    expect(r).toContain(`Pay to (no memo): ${deriveInvoiceAddress(ESCROW, 1003)}`);
    expect(r).toContain(`https://stellar.expert/explorer/testnet/tx/${"8a".repeat(32)}`);
  });

  it("/invoice shows Completed and Draft states", async () => {
    const done = await reply("/invoice #1001");
    expect(done).toContain("Invoice #1001: Completed");
    expect(done).toContain("Milestones released: 2 of 2");
    expect(done).toContain("2. Sign-off (50%): released");
    expect(done).toContain("On-chain receipts: 2");
    const draft = await reply("/invoice 1015");
    expect(draft).toContain("Invoice #1015: Draft");
    expect(draft).toContain("Due now: 240.3854309 XLM (live quote, 1.50% slippage guard)");
    expect(draft).not.toContain("Funding tx");
  });

  it("/invoice validates the id and maps not-found and upstream failures", async () => {
    for (const t of ["/invoice", "/invoice abc", "/invoice 0", "/invoice 1 2", "/invoice 99999999999"]) {
      expect(await reply(t)).toMatch(/^Usage: \/invoice/);
    }
    expect(calls).toHaveLength(0);
    expect(await reply("/invoice 404")).toBe("/invoice failed: invoice 404 not found");
    const logs: string[] = [];
    const r = await replyForText(stub, "/invoice 500", (l) => logs.push(l));
    expect(r.reply).toBe("/invoice failed: Stellar Testnet did not answer, please try again shortly.");
    expect(r.reply).not.toContain("socket");
    expect(logs[0]).toContain("socket hang up");
  });

  it("/stats summarizes the live snapshot, invariant, TTL, Reflector and heartbeat", async () => {
    const r = await reply("/stats");
    expect(calls).toEqual([{ name: "stats", args: [] }]);
    expect(r).toContain("ledger 6390123");
    expect(r).toContain("Passkey accounts: 9");
    expect(r).toContain("Invoices: 16 total, 9 funded, 6 completed, 0 refunded");
    expect(r).toContain("Total settled: $123.45");
    expect(r).toContain("Stranded: 0 stroops (invariant holds)");
    expect(r).toContain("TTL: OK, about 2027-02-01T00:00:00Z (695,174 ledgers left)");
    expect(r).toContain("EURC $1.0702, USDC $0.9998, XLM $0.1113 (fresh, USDC peg healthy)");
    expect(r).toContain("Heartbeat: 15/15 recorded runs passing, 15 valid SHA-256 fingerprints");
    expect(r).toContain(`Snapshot SHA-256: ${"f0".repeat(32)}`);
  });

  it("/proofs lists recorded proofs with explorer links", async () => {
    const r = await reply("/proofs");
    expect(calls).toEqual([{ name: "state", args: [] }]);
    expect(r).toContain("now at ledger 6390124");
    expect(r).toContain("1. fx-guard.quote_settlement");
    expect(r).toContain(`https://stellar.expert/explorer/testnet/tx/${"c3".repeat(32)}`);
    // Empty explorerUrl falls back to the derived link.
    expect(r).toContain(`https://stellar.expert/explorer/testnet/tx/${"73".repeat(32)}`);
  });

  it("unknown commands and plain text point to /help", async () => {
    expect(await reply("/withdraw all")).toMatch(/^Unknown command \/withdraw\./);
    expect(await reply("hi there")).toMatch(/^Send a command/);
    expect(calls).toHaveLength(0);
  });

  it("clamps replies to Telegram's 4096 character limit", () => {
    expect(clampTelegramText("x".repeat(5000))).toHaveLength(TELEGRAM_MAX_TEXT);
    expect(clampTelegramText("short")).toBe("short");
  });
});

describe("POST /api/telegram/webhook", () => {
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  let telegramOk = true;
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(telegramOk ? { ok: true, result: {} } : { ok: false, description: "Forbidden: bot was blocked by the user" }), {
      status: telegramOk ? 200 : 403,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const servers: Server[] = [];
  const bases: Record<string, string> = {};
  const listen = async (name: string, app: ReturnType<typeof createApp>) => {
    const s = app.listen(0, "127.0.0.1");
    await new Promise((r) => s.once("listening", r));
    servers.push(s);
    bases[name] = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  };

  beforeAll(async () => {
    await listen("open", createApp(stub, { telegram: { fetchImpl: fakeFetch } }));
    await listen("bot", createApp(stub, { telegram: { botToken: FAKE_TOKEN, webhookSecret: SECRET, fetchImpl: fakeFetch, apiBase: "https://telegram.test", log: quiet } }));
    await listen("limited", createApp(stub, { telegram: { fetchImpl: fakeFetch }, telegramLimitPerMinute: 1 }));
  });
  afterAll(() => {
    for (const s of servers) s.close();
  });
  beforeEach(() => {
    sent.length = 0;
    telegramOk = true;
  });

  const update = (text?: string) => ({ update_id: 1, message: { message_id: 42, chat: { id: 777, type: "private" }, ...(text === undefined ? {} : { text }) } });
  const hook = (base: string, body: unknown, secret?: string) =>
    fetch(`${base}/api/telegram/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(secret === undefined ? {} : { "x-telegram-bot-api-secret-token": secret }) },
      body: JSON.stringify(body),
    });

  it("without a bot token it returns the reply and never calls the Bot API", async () => {
    const r = await hook(bases.open!, update("/help"));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, handled: true, command: "help", delivered: false, deliveryError: null, reply: HELP_TEXT });
    expect(sent).toHaveLength(0);
    expect(new TelegramBot(stub).sendsReplies).toBe(false);
  });

  it("rejects a missing or wrong secret header with 401 before reading the update", async () => {
    for (const secret of [undefined, "wrong", `${SECRET}x`, ""]) {
      const r = await hook(bases.bot!, update("/stats"), secret);
      expect(r.status).toBe(401);
      expect((await r.json()).code).toBe("TelegramSecretMismatch");
    }
    expect(calls).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("with the secret and a token it replies through sendMessage to the same chat", async () => {
    const r = await hook(bases.bot!, update("/quote 25 EUR"), SECRET);
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ ok: true, handled: true, command: "quote", delivered: true, deliveryError: null });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(`https://telegram.test/bot${FAKE_TOKEN}/sendMessage`);
    expect(sent[0]!.body).toMatchObject({ chat_id: 777, text: j.reply, reply_parameters: { message_id: 42 } });
    expect(sent[0]!.body).not.toHaveProperty("parse_mode");
    expect(JSON.stringify(j)).not.toContain(FAKE_TOKEN);
  });

  it("answers 200 with delivered false when Telegram refuses the message", async () => {
    telegramOk = false;
    const r = await hook(bases.bot!, { ...update("/start"), message: undefined, edited_message: update("/start").message }, SECRET);
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ handled: true, command: "start", delivered: false });
    expect(j.deliveryError).toContain("bot was blocked by the user");
    expect(JSON.stringify(j)).not.toContain(FAKE_TOKEN);
  });

  it("acknowledges updates without text and rejects malformed bodies", async () => {
    const r = await hook(bases.open!, update());
    expect(await r.json()).toEqual({ ok: true, handled: false, command: null, delivered: false, deliveryError: null, reply: null });
    const cb = await hook(bases.open!, { update_id: 2, callback_query: { id: "x" } });
    expect((await cb.json()).handled).toBe(false);
    for (const bad of [{}, { update_id: "1" }, { update_id: 1, message: { chat: { id: 1 } } }]) {
      const b = await hook(bases.open!, bad);
      expect(b.status).toBe(400);
      expect((await b.json()).code).toBe("ValidationError");
    }
    expect((await fetch(`${bases.open}/api/telegram/webhook`)).status).toBe(404);
    expect(sent).toHaveLength(0);
  });

  it("has its own per-IP rate limit", async () => {
    const codes = [];
    for (let i = 0; i < 2; i++) codes.push((await hook(bases.limited!, update("/help"))).status);
    expect(codes).toEqual([200, 429]);
  });
});
