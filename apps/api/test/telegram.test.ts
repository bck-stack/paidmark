import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PaidmarkContractError, deriveInvoiceAddress } from "@paidmark/sdk";
import { API_CSP, SPA_CSP, createApp } from "../src/app.js";
import {
  HELP_TEXT,
  START_TEXT,
  TELEGRAM_MAX_CALLBACK_DATA,
  TELEGRAM_MAX_TEXT,
  TelegramBot,
  callbackToCommand,
  clampTelegramText,
  headline,
  escapeHtml,
  inlineKeyboard,
  isMiniAppOrigin,
  parseCommand,
  replyForText,
  resolveButtons,
  statusLabel,
  telegramConfigFromEnv,
  type ButtonSpec,
} from "../src/telegram.js";
import { HttpError, type ApiService } from "../src/types.js";

const ESCROW = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";
const G = "GBS4CXNTZZC2IUN64LUMTPNZMUDAQBCA3ETK5NATSYVMV4YZYTUIXA2M";
// Shape-valid fake Bot API token: never a real credential.
const FAKE_TOKEN = "123456789:TEST_fake-token_for_unit_tests_only_x";
const SECRET = "paidmark-test-secret_01";

const calls: { name: string; args: unknown[] }[] = [];
const quoteFixture = {
  invoice_currency: "EUR",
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
    reference: id === 1777 ? `<script>alert("x")</script> & Co` : `Retainer ${id}`,
    invoice_currency: "EUR",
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
    also_accepts: [], dates: { early_until: "0", early_bps: 0, due_ts: "0", late_bps: 0 },
    quoted_pay_amount_stroops: "2403854309",
    quoted_fx_rate_e7: "96154172",
    funded_amount: status === "Draft" ? "0" : "2403854309",
    released_amount: status === "Completed" ? "2403854309" : "0",
    refunded_amount: "0",
    discount_amount: "0",
    late_fee_e7: "0",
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
    if (currency === "USD" && pay === "USDC") throw new PaidmarkContractError("HostError: Error(Contract, #17)");
    return { ...quoteFixture, currency, pay_symbol: pay, cpuInstructions: 3_068_081 };
  }),
  getInvoice: rec("getInvoice", (id) => {
    if (id === 404) throw new HttpError(404, "invoice 404 not found", "InvoiceNotFound");
    if (id === 500) throw new Error("socket hang up from soroban-testnet");
    const status = id === 1001 ? "Completed" : id === 1015 ? "Draft" : id === 1016 ? "PartiallyReleased" : "Funded";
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
      version: "paidmark-stats-v2",
      network: "stellar-testnet",
      ledger: { sequence: 6390123, protocolVersion: 30 },
      contracts: { escrow: ESCROW, accountFactory: ESCROW, fxGuard: ESCROW },
      passkeyAccounts: 9,
      invoices: { total: 16, funded: 9, completed: 6, refunded: 0, milestonesReleased: 13, directReconciliations: 3, nextInvoiceId: "1017", byStatus: {} },
      totalSettledUsdE7: "1234500000",
      escrowBalance: [{ asset: "XLM", token: ESCROW, trackedStroops: "1", heldStroops: "1", unallocatedStroops: "0", strandedStroops: "0", invariantHolds: true }],
      strandedStroops: "0",
      ttl: { entries: 20, minLiveUntilLedger: 7085297, ledgersRemaining: 695174, estimatedExpiry: "2027-02-01T00:00:00Z", status: "OK" },
      reflector: { eur_usd_e7: "10702000", usdc_usd_e7: "9998000", xlm_usd_e7: "1113000", oldest_timestamp: "1", usdc_depeg_healthy: true, stale: false, redstone_xlm_usd_e7: "1112000", redstone_usdc_usd_e7: "9997000", diverged: false, fingerprint: "ab".repeat(32) },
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
        { step: 14, title: "guardian <rotate_passkey> & CAP-71", txHash: "9e".repeat(32), explorerUrl: "javascript:alert(1)" },
      ],
    },
  })),
} as unknown as ApiService;
const quiet = () => {};
const card = (text: string) => replyForText(stub, text, quiet);
const reply = async (text: string) => (await card(text)).reply;
const ORIGIN = "https://paidmark.onrender.com";
const webAppUrls = (rows: ButtonSpec[][]) => resolveButtons(rows, ORIGIN).flat().flatMap((b) => (b.kind === "web_app" ? [b.url] : []));
const callbackData = (rows: ButtonSpec[][]) => resolveButtons(rows, ORIGIN).flat().flatMap((b) => (b.kind === "callback" ? [b.data] : []));

beforeEach(() => {
  calls.length = 0;
});

describe("telegram command parsing", () => {
  it("parses commands, bot-name suffixes, case and extra whitespace", () => {
    expect(parseCommand("/start")).toEqual({ command: "start", args: [] });
    expect(parseCommand("  /QUOTE@PaidmarkBot   250  eur   usdc ")).toEqual({ command: "quote", args: ["250", "eur", "usdc"] });
    expect(parseCommand("/invoice 1003")).toEqual({ command: "invoice", args: ["1003"] });
    expect(parseCommand("hello /stats")).toBeNull();
    expect(parseCommand("/")).toBeNull();
    expect(parseCommand("/bad-name")).toBeNull();
  });

  it("reads the optional env vars, rejects malformed tokens and origins, and warns on a token without a secret", () => {
    expect(telegramConfigFromEnv({})).toEqual({ botToken: undefined, webhookSecret: undefined, publicOrigin: undefined, warnings: [] });
    const ok = telegramConfigFromEnv({ PAIDMARK_TELEGRAM_BOT_TOKEN: ` ${FAKE_TOKEN} `, PAIDMARK_TELEGRAM_WEBHOOK_SECRET: SECRET, PAIDMARK_PUBLIC_ORIGIN: `${ORIGIN}/` });
    expect(ok).toEqual({ botToken: FAKE_TOKEN, webhookSecret: SECRET, publicOrigin: ORIGIN, warnings: [] });
    const bad = telegramConfigFromEnv({ PAIDMARK_TELEGRAM_BOT_TOKEN: "not-a-token", PAIDMARK_TELEGRAM_WEBHOOK_SECRET: "has spaces", PAIDMARK_PUBLIC_ORIGIN: "https://evil.example/<x>" });
    expect(bad.botToken).toBeUndefined();
    expect(bad.webhookSecret).toBe("has spaces");
    expect(bad.publicOrigin).toBeUndefined();
    expect(bad.warnings).toHaveLength(3);
    const open = telegramConfigFromEnv({ PAIDMARK_TELEGRAM_BOT_TOKEN: FAKE_TOKEN });
    expect(open.botToken).toBeUndefined();
    expect(open.warnings[0]).toMatch(/needs PAIDMARK_TELEGRAM_WEBHOOK_SECRET/);
    expect(JSON.stringify(bad.warnings)).not.toContain("not-a-token");
  });
});

describe("telegram HTML escaping", () => {
  it("escapes &, <, > and double quotes", () => {
    expect(escapeHtml(`<a href="x">Tom & Jerry</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;Tom &amp; Jerry&lt;/a&gt;");
    expect(escapeHtml(1003)).toBe("1003");
    expect(escapeHtml("&amp;")).toBe("&amp;amp;");
  });

  it("escapes on-chain invoice text such as the reference", async () => {
    const r = await reply("/invoice 1777");
    expect(r).toContain("Reference: &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; Co");
    expect(r).not.toContain("<script>");
  });

  it("escapes proof titles and replaces a non-https explorer URL with the derived link", async () => {
    const r = await reply("/proofs");
    expect(r).toContain(">guardian &lt;rotate_passkey&gt; &amp; CAP-71</a>");
    expect(r).not.toContain("javascript:");
    expect(r).toContain(`14. <a href="https://stellar.expert/explorer/testnet/tx/${"9e".repeat(32)}">`);
  });

  it("only uses tags Telegram HTML supports", async () => {
    for (const t of ["/start", "/help", "/quote 25 EUR", "/invoice 1003", "/invoice 1001", "/stats", "/proofs", "/nope", "hi"]) {
      const r = await reply(t);
      const tags = [...r.matchAll(/<\/?([a-z]+)[\s>]/g)].map((m) => m[1]);
      for (const tag of tags) expect(["b", "code", "pre", "a", "i"]).toContain(tag);
    }
  });
});

describe("telegram inline keyboards", () => {
  it("accepts only https origins for Mini App buttons", () => {
    expect(isMiniAppOrigin(ORIGIN)).toBe(true);
    expect(isMiniAppOrigin("https://pay.example.com:8443")).toBe(true);
    for (const o of ["http://127.0.0.1:8788", "http://paidmark.onrender.com", "https://x.example/path", "", undefined, null]) expect(isMiniAppOrigin(o)).toBe(false);
  });

  it("/start has the app, demo checkout, receipt and quick callback rows", async () => {
    const { buttons } = await card("/start");
    expect(inlineKeyboard(buttons, ORIGIN)).toEqual({
      inline_keyboard: [
        [{ text: "Open the Work as the Client", web_app: { url: `${ORIGIN}/?tg=1` } }],
        [
          { text: "Catch a Broken File", web_app: { url: `${ORIGIN}/?view=work&studio=dishonest&tg=1` } },
          { text: "Prove an Income", web_app: { url: `${ORIGIN}/?view=income&tg=1` } },
        ],
        [
          { text: "Bill a Client", web_app: { url: `${ORIGIN}/?tab=invoice&tg=1` } },
          { text: "See a Receipt", web_app: { url: `${ORIGIN}/?receipt=1001&tg=1` } },
        ],
        [
          { text: "250 EUR -> XLM", callback_data: "cb:quote:250:EUR:XLM" },
          { text: "250 EUR -> USDC", callback_data: "cb:quote:250:EUR:USDC" },
          { text: "Live Stats", callback_data: "cb:stats" },
        ],
      ],
    });
  });

  it("drops web_app buttons and empty rows without an https origin", async () => {
    const { buttons } = await card("/start");
    const local = inlineKeyboard(buttons, "http://127.0.0.1:8788");
    expect(local?.inline_keyboard).toHaveLength(1);
    expect(JSON.stringify(local)).not.toContain("web_app");
    expect(inlineKeyboard((await card("/proofs")).buttons, "http://127.0.0.1:8788")).toBeNull();
    expect(inlineKeyboard([], ORIGIN)).toBeNull();
  });

  it("/help opens the app and offers quick callbacks", async () => {
    const { buttons } = await card("/help");
    expect(webAppUrls(buttons)).toEqual([`${ORIGIN}/?tg=1`]);
    expect(callbackData(buttons)).toEqual(["cb:quote:250:EUR:XLM", "cb:quote:250:EUR:USDC", "cb:stats", "cb:proofs"]);
  });

  it("/quote links to the invoice tab and toggles the settlement asset", async () => {
    const xlm = await card("/quote 2,500 EUR");
    expect(webAppUrls(xlm.buttons)).toEqual([`${ORIGIN}/?tg=1&tab=invoice`]);
    expect(resolveButtons(xlm.buttons, ORIGIN)[1]).toEqual([{ text: "Switch to USDC", kind: "callback", data: "cb:quote:2500:EUR:USDC" }]);
    const usdc = await card("/quote 25 EUR USDC");
    expect(resolveButtons(usdc.buttons, ORIGIN)[1]).toEqual([{ text: "Switch to XLM", kind: "callback", data: "cb:quote:25:EUR:XLM" }]);
  });

  it("/invoice buttons follow the invoice status", async () => {
    const funded = await card("/invoice 1003");
    expect(webAppUrls(funded.buttons)).toEqual([`${ORIGIN}/?invoice=1003&tg=1`]);
    expect(resolveButtons(funded.buttons, ORIGIN)[0]![0]!.text).toBe("Open invoice #1003");
    expect(callbackData(funded.buttons)).toEqual(["cb:invoice:1003"]);
    const draft = await card("/invoice 1015");
    expect(webAppUrls(draft.buttons)).toEqual([`${ORIGIN}/?invoice=1015&tg=1`]);
    expect(resolveButtons(draft.buttons, ORIGIN)[0]![0]!.text).toBe("Pay invoice #1015");
    const done = await card("/invoice 1001");
    expect(resolveButtons(done.buttons, ORIGIN).flat().map((b) => b.text)).toEqual(["Open the receipt of #1001", "Refresh #1001"]);
    expect(webAppUrls(done.buttons)).toEqual([`${ORIGIN}/?receipt=1001&tg=1`]);
  });

  it("/stats and /proofs open the matching Mini App views", async () => {
    const stats = await card("/stats");
    expect(resolveButtons(stats.buttons, ORIGIN)).toEqual([
      [
        { text: "Open Live Stats & Savings", kind: "web_app", url: `${ORIGIN}/?view=stats&tg=1` },
        { text: "Refresh Stats", kind: "callback", data: "cb:stats" },
      ],
    ]);
    expect(webAppUrls((await card("/proofs")).buttons)).toEqual([`${ORIGIN}/?tg=1&tab=audit`]);
  });

  it("errors and usage hints carry no buttons", async () => {
    expect((await card("/invoice 404")).buttons).toEqual([]);
    expect((await card("/quote 25")).buttons).toEqual([]);
  });

  it("maps callback data to read-only commands and rejects anything else", () => {
    expect(callbackToCommand("cb:quote:250:EUR:XLM")).toBe("/quote 250 EUR XLM");
    expect(callbackToCommand("cb:quote:12.5:USD:USDC")).toBe("/quote 12.5 USD USDC");
    expect(callbackToCommand("cb:invoice:1003")).toBe("/invoice 1003");
    expect(callbackToCommand("cb:stats")).toBe("/stats");
    expect(callbackToCommand("cb:proofs")).toBe("/proofs");
    expect(callbackToCommand("cb:help")).toBe("/help");
    for (const bad of [undefined, "", "cb:quote:250:GBP:XLM", "cb:quote:abc:EUR:XLM", "cb:invoice:1003 /stats", "cb:release:1003:0", "cb:fund:1003", "/stats", "cb:stats "]) {
      expect(callbackToCommand(bad)).toBeNull();
    }
  });

  it("keeps every callback_data within Telegram's 64 byte limit", async () => {
    for (const t of ["/start", "/help", "/quote 1000000.1234567 EUR USDC", "/invoice 4294967296", "/stats"]) {
      for (const d of callbackData((await card(t)).buttons)) {
        expect(Buffer.byteLength(d)).toBeLessThanOrEqual(TELEGRAM_MAX_CALLBACK_DATA);
        expect(callbackToCommand(d)).not.toBeNull();
      }
    }
  });
});

describe("telegram commands", () => {
  it("/start shows the value prop and every command", async () => {
    expect(await reply("/start")).toBe(START_TEXT);
    expect(START_TEXT.startsWith("<b>Paidmark</b>\n")).toBe(true);
    for (const c of ["/quote", "/invoice", "/stats", "/proofs", "/help", "test money"]) expect(START_TEXT).toContain(c);
    expect(calls).toHaveLength(0);
  });

  it("/help lists every command without touching the service", async () => {
    expect(await reply("/help")).toBe(HELP_TEXT);
    for (const c of ["/quote &lt;amount&gt; &lt;EUR|USD&gt; [XLM|USDC|EURC]", "/watch &lt;id&gt;", "/stop [id]", "/invoice &lt;id&gt;", "/stats", "/proofs"]) expect(HELP_TEXT).toContain(c);
    expect(calls).toHaveLength(0);
  });

  it("/quote forwards amount, currency and the default XLM asset to the live service", async () => {
    const r = await reply("/quote 25 EUR");
    expect(calls).toEqual([{ name: "quote", args: ["EUR", "25", "XLM"] }]);
    expect(r.startsWith("<b>Live rate</b>\n")).toBe(true);
    expect(r).toContain("<b>25.00 EUR = 240.3854309 XLM</b>");
    expect(r).toContain("Rate: <code>1 EUR = 9.6154172 XLM</code>");
    expect(r).toContain("EUR $1.0702, XLM $0.1113");
    expect(r).toContain("Invoice value: $26.75");
    expect(r).toContain("Paidmark adds nothing to the rate, and the network fee is paid for you.");
    expect(r).toMatch(/Prices from Reflector, checked against Chainlink and RedStone, \d{1,2} [A-Z][a-z]{2} \d{4}, \d\d:\d\d UTC, ledger 6385203/);
  });

  it("/quote claims no second source while none has a fresh price", async () => {
    const q = await stub.quote("EUR", "25", "XLM");
    vi.spyOn(stub, "quote").mockResolvedValueOnce({ ...q, confirmed: false });
    const r = await reply("/quote 25 EUR");
    expect(r).toContain("the second source has no fresh price right now");
    expect(r).not.toContain("checked against");
  });

  it("/quote names the exact oracle sources used by paidmark-fx-guard for each pair", async () => {
    const eurXlm = await reply("/quote 25 EUR XLM");
    expect(eurXlm).toContain("Reflector");
    expect(eurXlm).toContain("Chainlink");
    expect(eurXlm).toContain("RedStone");
    const eurEurc = await reply("/quote 25 EUR EURC");
    expect(eurEurc).toContain("Reflector");
    expect(eurEurc).toContain("Chainlink");
    expect(eurEurc).not.toContain("RedStone");
    const usdXlm = await reply("/quote 25 USD XLM");
    expect(usdXlm).toContain("Reflector");
    expect(usdXlm).toContain("RedStone");
    expect(usdXlm).not.toContain("Chainlink");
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
    ["/quote 25", /^Usage: \/quote &lt;amount&gt;/],
    ["/quote 25 EUR XLM extra", /^Usage: \/quote/],
    ["/quote abc EUR", /^Amount must be/],
    ["/quote 0 EUR", /^Amount must be/],
    ["/quote 1.123456789 EUR", /^Amount must be/],
    ["/quote 2000000 EUR", /^Amount must be/],
    ["/quote 25 GBP", /^Invoice currency must be EUR or USD/],
    ["/quote 25 EUR BTC", /^Settlement asset must be USDC, EURC or XLM/],
    ["/quote 25 USD EURC", /^EURC settles invoices in EUR/],
  ])("%s is rejected before any chain read", async (text, expected) => {
    expect(await reply(text)).toMatch(expected);
    expect(calls).toHaveLength(0);
  });

  it("/quote reports contract errors by name", async () => {
    expect(await reply("/quote 25 USD USDC")).toBe("/quote failed: contract error StablecoinDepegged (#17)");
  });

  it("/invoice <id> shows a funded invoice card with its amounts, milestones, split and funding tx", async () => {
    const r = await reply("/invoice 1003");
    expect(calls).toEqual([{ name: "getInvoice", args: [1003] }]);
    expect(r.startsWith("<b>Invoice #1003</b> [Funded]\n")).toBe(true);
    expect(r).toContain("Reference: Retainer 1003");
    expect(r).toContain("Amount: <b>25.00 EUR</b>, settled in XLM");
    expect(r).toContain("Paid in: 240.39 XLM, at 1 EUR = 9.6154 XLM\nPaid to the studio: 0.00 XLM\nHeld by the contract: 240.39 XLM");
    expect(r).toMatch(/Runs until: \d{1,2} [A-Z][a-z]{2} \d{4}, \d\d:\d\d UTC/);
    expect(r).toContain("<b>Milestones</b> (0 of 2 released)");
    expect(r).toContain("1. Delivery (50%): pending");
    expect(r).toContain("Split: 80% / 15% / 5% across 3 recipients");
    // It is paid, so nobody is asked to pay again.
    expect(r).not.toContain("Pay to");
    expect(r).toContain(`<a href="https://stellar.expert/explorer/testnet/tx/${"8a".repeat(32)}">See the payment on Stellar</a>`);
  });

  it("/invoice says which milestone is disputed and which one the client is looking at", async () => {
    const d = await stub.getInvoice(1003);
    const review = (i: number, over: object) => ({ milestone_index: i, released: false, delivered_at: "1797990000", disputed: false, ...over });
    vi.spyOn(stub, "getInvoice").mockResolvedValueOnce({ ...d, milestoneReview: [review(0, { disputed: true }), review(1, {})] } as never);
    const r = await reply("/invoice 1003");
    expect(r).toContain("1. Delivery (50%): disputed");
    expect(r).toContain("(50%): delivered, the client is looking");
    vi.spyOn(stub, "getInvoice").mockResolvedValueOnce({ ...d, milestoneReview: [review(0, { awarded_at: "1797990100", opened_at: "1797990110" }), review(1, { awarded_at: "1797990100", opened_at: "0" })] } as never);
    const approved = await reply("/invoice 1003");
    expect(approved).toContain("1. Delivery (50%): approved, the file is open\n");
    expect(approved).toContain("(50%): approved, the file is opening");
  });

  it("/invoice shows Completed, Draft and Partially Released states with plain labels", async () => {
    const done = await reply("/invoice #1001");
    expect(done).toContain("<b>Invoice #1001</b> [Completed]");
    expect(done).toContain("(2 of 2 released)");
    expect(done).toContain("2. Sign-off (50%): released");
    expect(done).toContain("Receipts on the ledger: 2");
    expect(done).not.toMatch(/Pay to|Pay by|Runs until|Held by/);
    const draft = await reply("/invoice 1015");
    expect(draft).toContain("<b>Invoice #1015</b> [Draft]");
    expect(draft).toContain("Due now: <b>240.3854309 XLM</b> (live quote, 1.50% slippage guard)");
    expect(draft).toContain(`Pay to (no memo):\n<code>${deriveInvoiceAddress(ESCROW, 1015)}</code>\nPay by: `);
    expect(draft).not.toContain("on Stellar");
    expect(await reply("/invoice 1016")).toContain("[Partially Released]");
    expect(statusLabel("Refunded")).toBe("Refunded");
    expect(statusLabel("SomethingNew")).toBe("SomethingNew");
  });

  it("answers /quote and /invoice with an example when Telegram's command menu sends them without values", async () => {
    const quote = await reply("/quote");
    expect(quote).toContain("Live rate");
    expect(quote).toContain("This is an example. Ask for your own amount: /quote 40 USD XLM");
    const invoice = await reply("/invoice");
    expect(invoice).toContain("<b>Invoice #1003</b>");
    expect(invoice).toContain("Look at another invoice by its number: /invoice &lt;id&gt;");
    expect(calls).toEqual([{ name: "quote", args: ["EUR", "250", "USDC"] }, { name: "getInvoice", args: [1003] }]);
    expect(await reply("/invoice 1003")).not.toContain("example");
  });

  it("/invoice validates the id and maps not-found and upstream failures", async () => {
    for (const t of ["/invoice abc", "/invoice 0", "/invoice 1 2", "/invoice 99999999999"]) {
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
    expect(r.startsWith("<b>Paidmark in numbers</b>\nStellar Testnet, ledger 6390123")).toBe(true);
    expect(r).toContain("Passkey accounts: 9");
    expect(r).toContain("Invoices: 16 total, 9 funded, 6 completed, 0 refunded");
    expect(r).toContain("Paid in so far: <b>$123.45</b>");
    expect(r).toContain("Every cent in the contract belongs to an invoice");
    expect(r).toContain("Contracts stay on the ledger until about 1 Feb 2027, 00:00 UTC (OK)");
    expect(r).toContain("Prices from Reflector, checked against RedStone and Chainlink: EUR $1.0702, USDC $0.9998, XLM $0.1113, fresh; USDC holds its dollar, RedStone and Chainlink agree");
    expect(r).toContain("Recorded checks: 15 of 15 passed");
    expect(r).toContain(`Fingerprint of these numbers (<code>SHA-256</code>):\n<code>${"f0".repeat(32)}</code>`);
  });

  it("/proofs lists every recorded proof with an explorer link", async () => {
    const r = await reply("/proofs");
    expect(calls).toEqual([{ name: "state", args: [] }]);
    expect(r.startsWith("<b>Transactions you can check</b>\n3 recorded Stellar Testnet transactions, now at ledger 6390124")).toBe(true);
    expect(r).toContain(`1. <a href="https://stellar.expert/explorer/testnet/tx/${"c3".repeat(32)}">fx-guard.quote_settlement</a>`);
    // Empty explorerUrl falls back to the derived link.
    expect(r).toContain(`<a href="https://stellar.expert/explorer/testnet/tx/${"73".repeat(32)}">`);
  });

  it("unknown commands and plain text point to /help", async () => {
    expect(await reply("/withdraw all")).toMatch(/^Unknown command \/withdraw\./);
    expect(await reply("hi there")).toMatch(/^Send a command/);
    expect(calls).toHaveLength(0);
  });

  it("clamps replies to Telegram's 4096 character limit at a line break", () => {
    expect(clampTelegramText("x".repeat(5000))).toHaveLength(TELEGRAM_MAX_TEXT);
    expect(clampTelegramText("short")).toBe("short");
    // A link counts with its text only, so a card full of links is sent whole.
    const links = Array.from({ length: 60 }, (_, i) => `<a href="https://stellar.expert/explorer/testnet/tx/${"a".repeat(64)}">proof ${i}</a>`).join("\n");
    expect(links.length).toBeGreaterThan(TELEGRAM_MAX_TEXT);
    expect(clampTelegramText(links)).toBe(links);
    const lines = Array.from({ length: 800 }, (_, i) => `<b>line ${i}</b>`).join("\n");
    const clamped = clampTelegramText(lines);
    expect(clamped.length).toBeLessThanOrEqual(TELEGRAM_MAX_TEXT);
    expect(clamped.endsWith("</b>\n...")).toBe(true);
  });
});

describe("the proof card", () => {
  it("holds every recorded proof of this deployment", () => {
    const recorded = JSON.parse(readFileSync(new URL("../../../deployments/testnet.json", import.meta.url), "utf8")).proofs as { title: string }[];
    const shown = recorded.map((p, i) => `${i + 1}. ${headline(p.title)}`);
    expect(shown.join("\n").length).toBeLessThan(TELEGRAM_MAX_TEXT - 200);
    for (const line of shown) expect(line).not.toMatch(/ \.\.\.$/);
    expect(headline("short title")).toBe("short title");
  });
});

describe("POST /api/telegram/webhook", () => {
  const sent: { url: string; method: string; body: Record<string, unknown> }[] = [];
  const failing = new Set<string>();
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split("/").at(-1)!;
    sent.push({ url: String(url), method, body: JSON.parse(String(init?.body)) });
    const fail = failing.has(method);
    return new Response(JSON.stringify(fail ? { ok: false, description: `Forbidden: bot was blocked by the user (${FAKE_TOKEN})` } : { ok: true, result: true }), {
      status: fail ? 403 : 200,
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
  const logs: string[] = [];

  beforeAll(async () => {
    await listen("open", createApp(stub, { telegram: { fetchImpl: fakeFetch } }));
    await listen("bot", createApp(stub, { telegram: { botToken: FAKE_TOKEN, webhookSecret: SECRET, fetchImpl: fakeFetch, apiBase: "https://telegram.test", log: (l) => logs.push(l) } }));
    await listen("pinned", createApp(stub, { telegram: { fetchImpl: fakeFetch, publicOrigin: "https://pay.example.com" } }));
    await listen("limited", createApp(stub, { telegram: { fetchImpl: fakeFetch }, telegramLimitPerMinute: 1 }));
  });
  afterAll(() => {
    for (const s of servers) s.close();
  });
  beforeEach(() => {
    sent.length = 0;
    logs.length = 0;
    failing.clear();
  });

  const HTTPS = { "x-forwarded-proto": "https", "x-forwarded-host": "paidmark.onrender.com" };
  const update = (text?: string) => ({ update_id: 1, message: { message_id: 42, chat: { id: 777, type: "private" }, ...(text === undefined ? {} : { text }) } });
  const press = (data?: string, withMessage = true) => ({
    update_id: 3,
    callback_query: {
      id: "cbq-1",
      from: { id: 555, is_bot: false, first_name: "Ada" },
      chat_instance: "ci",
      ...(withMessage ? { message: { message_id: 99, chat: { id: 777, type: "private" }, date: 1 } } : {}),
      ...(data === undefined ? {} : { data }),
    },
  });
  const hook = (base: string, body: unknown, secret?: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/telegram/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers, ...(secret === undefined ? {} : { "x-telegram-bot-api-secret-token": secret }) },
      body: JSON.stringify(body),
    });

  it("without a bot token it returns the HTML card and button spec and never calls the Bot API", async () => {
    const r = await hook(bases.open!, update("/help"));
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ ok: true, handled: true, update: "message", command: "help", delivered: false, deliveryError: null, callbackAnswered: false, reply: HELP_TEXT, parseMode: "HTML", miniAppButtons: false });
    // The local origin is http, so the web_app button is only in the spec.
    expect(j.buttons[0]).toEqual([{ text: "Open Paidmark App", kind: "web_app", url: `${bases.open}/?tg=1` }]);
    expect(JSON.stringify(j.replyMarkup)).not.toContain("web_app");
    expect(j.replyMarkup.inline_keyboard[0][0]).toEqual({ text: "250 EUR -> XLM", callback_data: "cb:quote:250:EUR:XLM" });
    expect(sent).toHaveLength(0);
    expect(new TelegramBot(stub).sendsReplies).toBe(false);
  });

  it("binds web_app buttons to the forwarded https origin", async () => {
    const j = await (await hook(bases.open!, update("/start"), undefined, HTTPS)).json();
    expect(j.miniAppButtons).toBe(true);
    expect(j.replyMarkup.inline_keyboard[0]).toEqual([{ text: "Open the Work as the Client", web_app: { url: `${ORIGIN}/?tg=1` } }]);
    expect(j.replyMarkup.inline_keyboard[2][0]).toEqual({ text: "Bill a Client", web_app: { url: `${ORIGIN}/?tab=invoice&tg=1` } });
  });

  it("prefers options.publicOrigin over the request origin", async () => {
    const j = await (await hook(bases.pinned!, update("/invoice 1001"), undefined, HTTPS)).json();
    expect(j.replyMarkup.inline_keyboard[0]).toEqual([{ text: "Open the receipt of #1001", web_app: { url: "https://pay.example.com/?receipt=1001&tg=1" } }]);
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

  it("with the secret and a token it sends an HTML card with an inline keyboard to the same chat", async () => {
    const r = await hook(bases.bot!, update("/quote 25 EUR"), SECRET, HTTPS);
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ ok: true, handled: true, command: "quote", delivered: true, deliveryError: null });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(`https://telegram.test/bot${FAKE_TOKEN}/sendMessage`);
    expect(sent[0]!.body).toEqual({
      chat_id: 777,
      text: j.reply,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_parameters: { message_id: 42, allow_sending_without_reply: true },
      reply_markup: {
        inline_keyboard: [
          [{ text: "Create Invoice in Paidmark", web_app: { url: `${ORIGIN}/?tg=1&tab=invoice` } }],
          [{ text: "Switch to USDC", callback_data: "cb:quote:25:EUR:USDC" }],
        ],
      },
    });
    expect(JSON.stringify(j)).not.toContain(FAKE_TOKEN);
  });

  it("omits reply_markup when a card has no buttons left", async () => {
    await hook(bases.bot!, update("/proofs"), SECRET);
    expect(sent[0]!.body).not.toHaveProperty("reply_markup");
    expect(sent[0]!.body.parse_mode).toBe("HTML");
  });

  it("answers 200 with delivered false when Telegram refuses the message and scrubs the token", async () => {
    failing.add("sendMessage");
    const r = await hook(bases.bot!, { ...update("/start"), message: undefined, edited_message: update("/start").message }, SECRET);
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ handled: true, command: "start", delivered: false });
    expect(j.deliveryError).toContain("bot was blocked by the user (<bot-token>)");
    expect(JSON.stringify(j)).not.toContain(FAKE_TOKEN);
    expect(logs.join("\n")).not.toContain(FAKE_TOKEN);
  });

  it("answers a callback_query, then sends the same read-only card to the chat", async () => {
    const r = await hook(bases.bot!, press("cb:quote:250:EUR:USDC"), SECRET, HTTPS);
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ handled: true, update: "callback_query", command: "quote", callbackAnswered: true, delivered: true, parseMode: "HTML" });
    expect(calls).toEqual([{ name: "quote", args: ["EUR", "250", "USDC"] }]);
    expect(sent.map((s) => s.method)).toEqual(["answerCallbackQuery", "sendMessage"]);
    expect(sent[0]!.body).toEqual({ callback_query_id: "cbq-1" });
    expect(sent[1]!.body).toMatchObject({ chat_id: 777, parse_mode: "HTML", text: j.reply });
    expect(sent[1]!.body).not.toHaveProperty("reply_parameters");
    expect(j.replyMarkup.inline_keyboard[1]).toEqual([{ text: "Switch to XLM", callback_data: "cb:quote:250:EUR:XLM" }]);
  });

  it.each([
    ["cb:invoice:1003", "invoice", "getInvoice"],
    ["cb:stats", "stats", "stats"],
    ["cb:proofs", "proofs", "state"],
    ["cb:help", "help", null],
  ])("callback %s runs /%s", async (data, command, serviceCall) => {
    const j = await (await hook(bases.bot!, press(data), SECRET)).json();
    expect(j).toMatchObject({ handled: true, command, callbackAnswered: true, delivered: true });
    expect(calls.map((c) => c.name)).toEqual(serviceCall ? [serviceCall] : []);
  });

  it("falls back to the user's chat when the callback has no message", async () => {
    await hook(bases.bot!, press("cb:stats", false), SECRET);
    expect(sent[1]!.body.chat_id).toBe(555);
  });

  it("answers unknown callback data with a notice and runs nothing", async () => {
    const j = await (await hook(bases.bot!, press("cb:release:1003:0"), SECRET)).json();
    expect(j).toMatchObject({ handled: false, update: "callback_query", callbackAnswered: true, delivered: false, reply: null });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.method).toBe("answerCallbackQuery");
    expect(sent[0]!.body.text).toMatch(/no longer available/);
    expect(calls).toHaveLength(0);
  });

  it("still replies when answerCallbackQuery fails, and logs without the token", async () => {
    failing.add("answerCallbackQuery");
    const j = await (await hook(bases.bot!, press("cb:help"), SECRET)).json();
    expect(j).toMatchObject({ handled: true, callbackAnswered: false, delivered: true });
    expect(logs.some((l) => l.includes("answerCallbackQuery failed") && l.includes("<bot-token>"))).toBe(true);
    expect(logs.join("\n")).not.toContain(FAKE_TOKEN);
  });

  it("follows an invoice from the payment page's link, stops on request, and passes the news on", async () => {
    const asked: unknown[][] = [];
    const follow = {
      start: async (...a: unknown[]) => (asked.push(["start", ...a]), true),
      stop: async (...a: unknown[]) => (asked.push(["stop", ...a]), 1),
    };
    const bot = new TelegramBot(stub, { botToken: FAKE_TOKEN, fetchImpl: fakeFetch, publicOrigin: "https://pay.example.com", follow });
    const say = async (text: string) => (await bot.handleWebhook(undefined, update(text))).reply!;
    expect(await say("/start watch_1026")).toContain("<b>invoice #1026</b>");
    expect(await say("/watch 7")).toContain("invoice #7");
    expect(await say("/watch seven")).toMatch(/^Usage: \/watch/);
    expect(await say("/stop 7")).toBe("Done. No more messages about invoice #7.");
    await say("/stop");
    expect(asked).toEqual([["start", 1026, 777], ["start", 7, 777], ["stop", 777, 7], ["stop", 777, undefined]]);
    // A plain /start is still the welcome card.
    expect(await say("/start")).toBe(START_TEXT);

    sent.length = 0;
    await bot.notify(777, { invoiceId: 1026, type: "milestone.delivered", txHash: "ab".repeat(32) });
    expect(sent[0]!.body).toMatchObject({ chat_id: 777, reply_markup: { inline_keyboard: [[{ web_app: { url: "https://pay.example.com/?invoice=1026&tg=1" } }]] } });
    expect(String(sent[0]!.body.text)).toContain("within 7 days");
    // A dropped connection is tried again; only a third one in a row gives up, with the reason.
    let drops = 2;
    const shaky = (async (...a: Parameters<typeof fetch>) => {
      if (drops-- > 0) throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
      return fakeFetch(...a);
    }) as typeof fetch;
    const flaky = new TelegramBot(stub, { botToken: FAKE_TOKEN, fetchImpl: shaky, log: () => {} });
    expect(await flaky.handleWebhook(undefined, update("/start"))).toMatchObject({ delivered: true });
    drops = 3;
    expect(await flaky.handleWebhook(undefined, update("/start"))).toMatchObject({ delivered: false, deliveryError: "fetch failed: ECONNRESET" });
    failing.add("sendMessage");
    const err = await bot.notify(777, { invoiceId: 1026, type: "milestone.released", txHash: "ab".repeat(32) }).catch((e: Error) => e.message);
    expect(err).toContain("Forbidden");
    expect(err).not.toContain(FAKE_TOKEN);
  });

  it("without a token a callback returns the card but calls nothing", async () => {
    const j = await (await hook(bases.open!, press("cb:stats"))).json();
    expect(j).toMatchObject({ handled: true, update: "callback_query", command: "stats", callbackAnswered: false, delivered: false });
    expect(sent).toHaveLength(0);
  });

  it("acknowledges updates without text or callback data and rejects malformed bodies", async () => {
    const r = await hook(bases.open!, update());
    expect(await r.json()).toMatchObject({ ok: true, handled: false, update: null, command: null, delivered: false, reply: null, buttons: [], replyMarkup: null });
    expect((await (await hook(bases.open!, { update_id: 2, callback_query: { id: "x" } })).json()).handled).toBe(false);
    for (const bad of [{}, { update_id: "1" }, { update_id: 1, message: { chat: { id: 1 } } }, { update_id: 1, callback_query: { data: "cb:stats" } }]) {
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

  it("GET /api/telegram/status reports Mini App and callback support with the menu button URL", async () => {
    const r = await fetch(`${bases.open}/api/telegram/status`, { headers: HTTPS });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      bot: "@paidmark_bot",
      readOnly: true,
      spendsXlm: 0,
      sendsReplies: false,
      checksSecret: false,
      parseMode: "HTML",
      miniAppSupported: true,
      callbackQueriesSupported: true,
      menuButtonUrl: `${ORIGIN}/?tg=1`,
      miniAppButtons: true,
      deepLinks: { checkout: `${ORIGIN}/?invoice=1003&tg=1`, receipt: `${ORIGIN}/?receipt=1001&tg=1`, stats: `${ORIGIN}/?view=stats&tg=1`, proofLedger: `${ORIGIN}/?tg=1&tab=audit` },
    });
    const bot = await (await fetch(`${bases.bot}/api/telegram/status`)).json();
    expect(bot).toMatchObject({ sendsReplies: true, checksSecret: true, miniAppButtons: false });
    expect(JSON.stringify(bot)).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(bot)).not.toContain(SECRET);
  });
});

describe("Telegram Mini App framing headers", () => {
  let server: Server;
  let base = "";
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmark-tg-"));
    writeFileSync(join(dir, "index.html"), '<!doctype html><div id="root"></div>');
    writeFileSync(join(dir, "recovery.html"), "<!doctype html><title>exit</title>");
    server = createApp(stub, { webDist: dir, recoveryHtml: join(dir, "recovery.html") }).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.close();
  });

  it("lets only the income prover compile WebAssembly, and only in its own worker", async () => {
    const csp = async (path: string) => (await fetch(base + path)).headers.get("content-security-policy") ?? "";
    expect(await csp("/assets/prover.worker-Ab12.js")).toBe("default-src 'none'; script-src 'self' 'wasm-unsafe-eval'");
    for (const page of ["/", "/?view=income", "/assets/index-Ab12.js"]) expect(await csp(page)).not.toContain("unsafe-eval");
  });

  it("lets Telegram Web frame the SPA routes", async () => {
    for (const p of ["/", "/?tg=1", "/?invoice=1003&tg=1", "/?receipt=1001&tg=1", "/?view=stats&tg=1", "/?tg=1&tab=audit", "/index.html"]) {
      const r = await fetch(base + p);
      expect(r.status).toBe(200);
      const csp = r.headers.get("content-security-policy") ?? "";
      expect(csp).toBe(SPA_CSP);
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("connect-src 'self' https://soroban-testnet.stellar.org https://soroban-rpc.testnet.stellar.gateway.fm https://horizon-testnet.stellar.org https://friendbot.stellar.org;");
      expect(csp).toContain("frame-ancestors 'self' https://web.telegram.org https://*.telegram.org");
      expect(csp).not.toContain("frame-ancestors 'none'");
      expect(csp).not.toMatch(/script-src[^;]*https?:/);
      expect(r.headers.get("x-frame-options")).toBeNull();
    }
  });

  it("keeps /recovery and the API unframeable", async () => {
    const rec = await fetch(`${base}/recovery`);
    expect(rec.status).toBe(200);
    expect(rec.headers.get("x-frame-options")).toBe("DENY");
    expect(rec.headers.get("content-security-policy")).toMatch(/^default-src 'none'.*; frame-ancestors 'none'$/);
    expect(rec.headers.get("content-security-policy")).not.toContain("telegram");
    for (const p of ["/api/telegram/status", "/api/nope"]) {
      const r = await fetch(base + p);
      expect(r.headers.get("x-frame-options")).toBe("DENY");
      expect(r.headers.get("content-security-policy")).toBe(API_CSP);
    }
    expect(API_CSP).toContain("frame-ancestors 'none'");
    expect(API_CSP).toContain("connect-src 'self';");
  });
});
