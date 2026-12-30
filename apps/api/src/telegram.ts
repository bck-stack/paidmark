/**
 * Optional Telegram bot for Paidmark (read-only, 0 XLM).
 *
 * `POST /api/telegram/webhook` receives Telegram updates. When
 * `PAIDMARK_TELEGRAM_WEBHOOK_SECRET` is set, the request must carry the same
 * value in `X-Telegram-Bot-Api-Secret-Token` (compared in constant time).
 * Replies are HTML cards (`parse_mode: "HTML"`) with an inline keyboard.
 * They go out through the Bot API `sendMessage` method only when
 * `PAIDMARK_TELEGRAM_BOT_TOKEN` is set; without a token the endpoint answers
 * with the card and its buttons so it can be tested locally. Every command is
 * backed by the same live service as the web app.
 *
 * The bot never signs or submits a transaction. Callback buttons map to the
 * same read-only commands; anything that moves funds (paying an invoice,
 * releasing a milestone, deploying or rotating a passkey) is a `web_app`
 * button that opens the Paidmark Mini App on the matching view. Telegram only
 * accepts `https://` Mini App URLs, so `web_app` buttons are left out of the
 * keyboard when the public origin is not https (local runs and tests); the
 * full button spec is still returned in the webhook JSON.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { PAY_SYMBOLS, PaidmarkContractError, acceptedSymbols, payStage, errorMessage, explorerTx, fromE7, payProblem, symbolToCurrency, type PaySymbol } from "@paidmark/sdk";
import { z } from "zod";
import { TELEGRAM_BOT_HANDLE } from "./discovery.js";
import { HttpError, type ApiService } from "./types.js";

/** Header Telegram sends when `setWebhook` was called with `secret_token`. */
export const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";
/** Telegram's limit for one text message. */
export const TELEGRAM_MAX_TEXT = 4096;
/** Telegram's limit for `callback_data`, in bytes. */
export const TELEGRAM_MAX_CALLBACK_DATA = 64;

const TOKEN_RE = /^\d{5,16}:[A-Za-z0-9_-]{30,64}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{1,256}$/;
const AMOUNT_RE = /^\d{1,9}(\.\d{1,7})?$/;
const ORIGIN_RE = /^https?:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::\d{1,5})?$/;
const CURRENCIES = ["EUR", "USD"] as const;

export interface TelegramOptions {
  /** Bot API token. Replies are only sent when it is set. */
  botToken?: string;
  /** Expected `X-Telegram-Bot-Api-Secret-Token` value; unset disables the check. */
  webhookSecret?: string;
  /**
   * Public origin for Mini App buttons, e.g. `https://paidmark.onrender.com`.
   * When unset, the origin of each webhook request is used.
   */
  publicOrigin?: string;
  /** Bot API base URL (tests point it elsewhere). */
  apiBase?: string;
  /** Injected for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Send timeout in milliseconds. */
  sendTimeoutMs?: number;
  log?: (line: string) => void;
  /** Lets a chat follow an invoice. Without it, `/watch` says that this server sends no news. */
  follow?: {
    start: (invoiceId: number, chatId: number) => Promise<boolean>;
    stop: (chatId: number, invoiceId?: number) => Promise<number>;
  };
}

/** What a chat reads when something happens to an invoice it follows. */
export const NEWS: Partial<Record<string, string>> = {
  "milestone.delivered": "New work is ready for your review. Approve it or dispute it within 7 days; after that the contractor can collect the payment.",
  "milestone.dispute_resolved": "The dispute has been decided.",
  "milestone.split_offered": "One side offered to split a milestone. It counts as soon as the other side names the same part.",
  "milestone.split": "A milestone was split: a part for the contractor, the rest back to the payer.",
  "milestone.awarded": "A milestone was approved. The money is set aside and the key of the file is on its way.",
  "milestone.opened": "The key of the file is here. Open the invoice now: your device opens the file, checks every piece and settles the payment. A file that is not as promised brings the money back, but only within one hour.",
  "milestone.bad_file": "The opened file was not what the studio promised. The money went back to the payer.",
  "milestone.never_opened": "The key of a file never came. The money went back to the payer.",
  "milestone.released": "A milestone was paid out.",
  "invoice.caught_up": "This server was away for days and missed some steps. The invoice page shows where it stands now.",
  "invoice.refunded": "The money that was still in escrow went back to the payer.",
};

export interface TelegramConfig {
  botToken?: string;
  webhookSecret?: string;
  publicOrigin?: string;
  warnings: string[];
}

/**
 * Reads the optional env vars. A malformed token disables delivery; a
 * malformed secret is still enforced (fail closed), with a warning. A
 * malformed `PAIDMARK_PUBLIC_ORIGIN` is ignored, with a warning.
 */
export function telegramConfigFromEnv(env: Record<string, string | undefined>): TelegramConfig {
  const warnings: string[] = [];
  const token = env.PAIDMARK_TELEGRAM_BOT_TOKEN?.trim() || undefined;
  const secret = env.PAIDMARK_TELEGRAM_WEBHOOK_SECRET?.trim() || undefined;
  const origin = env.PAIDMARK_PUBLIC_ORIGIN?.trim().replace(/\/+$/, "") || undefined;
  let botToken: string | undefined;
  let publicOrigin: string | undefined;
  if (token) {
    if (TOKEN_RE.test(token) && secret) botToken = token;
    else if (TOKEN_RE.test(token)) warnings.push("PAIDMARK_TELEGRAM_BOT_TOKEN needs PAIDMARK_TELEGRAM_WEBHOOK_SECRET, so that only Telegram can post updates; Telegram replies are disabled");
    else warnings.push("PAIDMARK_TELEGRAM_BOT_TOKEN does not look like a Bot API token; Telegram replies are disabled");
  }
  if (secret && !SECRET_RE.test(secret)) {
    warnings.push("PAIDMARK_TELEGRAM_WEBHOOK_SECRET should be 1 to 256 characters of A-Z, a-z, 0-9, _ or -; Telegram will reject it in setWebhook");
  }
  if (origin) {
    if (ORIGIN_RE.test(origin)) publicOrigin = origin.toLowerCase();
    else warnings.push("PAIDMARK_PUBLIC_ORIGIN must look like https://host[:port]; Mini App buttons use the request origin instead");
  }
  return { botToken, webhookSecret: secret, publicOrigin, warnings };
}

const chatMessage = z
  .object({
    message_id: z.number().int(),
    chat: z.object({ id: z.number().int() }).passthrough(),
    text: z.string().max(TELEGRAM_MAX_TEXT).optional(),
  })
  .passthrough();

const callbackQuery = z
  .object({
    id: z.string().min(1).max(256),
    from: z.object({ id: z.number().int() }).passthrough().optional(),
    message: z
      .object({ message_id: z.number().int(), chat: z.object({ id: z.number().int() }).passthrough() })
      .passthrough()
      .optional(),
    data: z.string().max(256).optional(),
  })
  .passthrough();

export const telegramUpdateSchema = z
  .object({
    update_id: z.number().int(),
    message: chatMessage.optional(),
    edited_message: chatMessage.optional(),
    callback_query: callbackQuery.optional(),
  })
  .passthrough();

export type TelegramUpdate = z.infer<typeof telegramUpdateSchema>;

export interface ParsedCommand {
  command: string;
  args: string[];
}

/** Parses `/cmd arg1 arg2` and `/cmd@BotName ...`; returns null for plain text. */
export function parseCommand(text: string): ParsedCommand | null {
  const parts = text.trim().split(/\s+/);
  const head = parts[0] ?? "";
  const m = /^\/([A-Za-z0-9_]{1,32})(?:@[A-Za-z0-9_]{1,64})?$/.exec(head);
  if (!m) return null;
  return { command: m[1]!.toLowerCase(), args: parts.slice(1).filter(Boolean) };
}

/** Escapes text for Telegram HTML: `&`, `<`, `>` and `"`. */
export function escapeHtml(value: unknown): string {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

/** A button before it is bound to an origin: a Mini App path or a callback. */
export type ButtonSpec = { text: string; webApp: string } | { text: string; callback: string };

/** A button bound to an origin, as returned in the webhook JSON. */
export type ResolvedButton = { text: string; kind: "web_app"; url: string } | { text: string; kind: "callback"; data: string };

export type InlineKeyboardButton = { text: string; web_app: { url: string } } | { text: string; callback_data: string };

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

/** True when Telegram accepts the origin for `web_app` buttons. */
export function isMiniAppOrigin(origin: string | null | undefined): origin is string {
  return typeof origin === "string" && /^https:\/\/[^/\s?#]+$/.test(origin);
}

/** Binds button specs to an origin. */
export function resolveButtons(rows: ButtonSpec[][], origin: string): ResolvedButton[][] {
  const base = origin.replace(/\/+$/, "");
  return rows.map((row) =>
    row.map((b): ResolvedButton => ("webApp" in b ? { text: b.text, kind: "web_app", url: `${base}${b.webApp}` } : { text: b.text, kind: "callback", data: b.callback })),
  );
}

/**
 * Builds the Telegram `reply_markup`. `web_app` buttons are only kept for an
 * https origin; rows left empty are dropped. Returns null when no button is left.
 */
export function inlineKeyboard(rows: ButtonSpec[][], origin: string | null | undefined): InlineKeyboardMarkup | null {
  const miniApp = isMiniAppOrigin(origin);
  const keyboard = resolveButtons(rows, origin ?? "")
    .map((row) =>
      row.flatMap((b): InlineKeyboardButton[] => {
        if (b.kind === "callback") return [{ text: b.text, callback_data: b.data }];
        return miniApp ? [{ text: b.text, web_app: { url: b.url } }] : [];
      }),
    )
    .filter((row) => row.length > 0);
  return keyboard.length ? { inline_keyboard: keyboard } : null;
}

const webApp = (text: string, path: string): ButtonSpec => ({ text, webApp: path });
const callback = (text: string, data: string): ButtonSpec => ({ text, callback: data });

const OPEN_APP = webApp("Open Paidmark App", "/?tg=1");
const QUICK_ROW: ButtonSpec[] = [
  callback("250 EUR -> XLM", "cb:quote:250:EUR:XLM"),
  callback("250 EUR -> USDC", "cb:quote:250:EUR:USDC"),
  callback("Live Stats", "cb:stats"),
];
const START_BUTTONS: ButtonSpec[][] = [
  [webApp("Open the Work as the Client", "/?tg=1")],
  [webApp("Catch a Broken File", "/?view=work&studio=dishonest&tg=1"), webApp("Prove an Income", "/?view=income&tg=1")],
  [webApp("Bill a Client", "/?tab=invoice&tg=1"), webApp("See a Receipt", "/?receipt=1001&tg=1")],
  QUICK_ROW,
];
const HELP_BUTTONS: ButtonSpec[][] = [[OPEN_APP], QUICK_ROW, [callback("Proofs", "cb:proofs")]];

/**
 * Maps `callback_data` to the read-only command it stands for:
 * `cb:quote:<amt>:<cur>:<pay>`, `cb:invoice:<id>`, `cb:stats`, `cb:proofs`,
 * `cb:help`. Returns null for anything else.
 */
export function callbackToCommand(data: string | undefined): string | null {
  if (!data) return null;
  if (data === "cb:stats") return "/stats";
  if (data === "cb:proofs") return "/proofs";
  if (data === "cb:help") return "/help";
  if (data === "cb:start") return "/start";
  const q = /^cb:quote:(\d{1,9}(?:\.\d{1,7})?):(EUR|USD):(XLM|USDC|EURC)$/.exec(data);
  if (q) return `/quote ${q[1]} ${q[2]} ${q[3]}`;
  const i = /^cb:invoice:(\d{1,10})$/.exec(data);
  if (i) return `/invoice ${i[1]}`;
  return null;
}

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

const COMMAND_LINES = [
  "<b>Commands</b>",
  "/quote &lt;amount&gt; &lt;EUR|USD&gt; [XLM|USDC|EURC] - what an invoice costs right now",
  "/invoice &lt;id&gt; - where an invoice stands",
  "/watch &lt;id&gt; - a message here when work arrives or money moves",
  "/stop [id] - no more messages about it",
  "/stats - the numbers of the contract",
  "/proofs - transactions you can check on Stellar",
  "/help - this list",
];

/** The same sale for people who prefer a terminal; a tap on it copies the command. */
const TERMINAL_LINE = "Rather in a terminal? <code>npx -y https://paidmark.onrender.com/paidmark.tgz try</code>";

export const HELP_TEXT = [
  "<b>Paidmark bot</b>",
  "Stellar Testnet, read-only, 0 XLM spent.",
  "",
  ...COMMAND_LINES,
  "",
  "Paying, releasing milestones and passkey setup happen in the Paidmark App.",
  TERMINAL_LINE,
].join("\n");

export const START_TEXT = [
  "<b>Paidmark</b>",
  "Your client pays. The file opens.",
  "",
  "Bill in euros and send one link. Your client sees the finished work, but locked. One press with a finger opens it, and the contract pays you once the file is the one you promised. If it is not, the money goes back.",
  "",
  "Try it as the client: press the first button. A 2 EUR logo is finished and paid with test money, and it opens when you approve.",
  TERMINAL_LINE,
  "",
  "Or ask here: /quote 250 EUR USDC, /invoice 1003, /stats, /proofs, /help",
].join("\n");

const QUOTE_USAGE = "Usage: /quote &lt;amount&gt; &lt;EUR|USD&gt; [XLM|USDC|EURC]\nExample: /quote 250 EUR XLM";
const INVOICE_USAGE = "Usage: /invoice &lt;id&gt;\nExample: /invoice 1003";

const STATUS_LABELS: Record<string, string> = {
  Draft: "Draft",
  Funded: "Funded",
  PartiallyReleased: "Partially Released",
  Completed: "Completed",
  Refunded: "Refunded",
};
/** Plain status label for an on-chain invoice status. */
export const statusLabel = (status: string): string => STATUS_LABELS[status] ?? status;

/** `24 Jan 2027, 17:18 UTC` */
const when = (secs: string | number): string => {
  const n = Number(secs);
  if (!Number.isFinite(n) || n <= 0) return "unknown";
  const [, day, month, year, time] = new Date(n * 1000).toUTCString().split(" ");
  return `${Number(day)} ${month} ${year}, ${time!.slice(0, 5)} UTC`;
};
/** An amount for reading, rounded to cents. What somebody has to type into a wallet keeps all its digits. */
const cents = (e7: string | bigint): string => fromE7(BigInt(e7) + 50_000n, 2);
const usd = (e7: string, digits = 2): string => `$${fromE7(e7, digits)}`;
const currencyOf = (symbol: string): string => symbolToCurrency(symbol) ?? symbol;
const pct = (bps: number): string => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
const safeHref = (url: string | undefined, txHash: string): string => (url && /^https:\/\/[^\s"<>]+$/.test(url) ? url : explorerTx(txHash));
const link = (href: string, label: string): string => `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;

export interface BotCard {
  command: string | null;
  /** HTML text (`parse_mode: "HTML"`). */
  reply: string;
  buttons: ButtonSpec[][];
}

const card = (reply: string, buttons: ButtonSpec[][] = []): Omit<BotCard, "command"> => ({ reply, buttons });

function failure(e: unknown, what: string, log: (line: string) => void): string {
  if (e instanceof HttpError) return `${what} failed: ${escapeHtml(e.message)}`;
  if (e instanceof PaidmarkContractError) {
    return e.errorName ? `${what} failed: contract error ${escapeHtml(e.errorName)} (#${e.code})` : `${what} failed: ${escapeHtml(e.message)}`;
  }
  log(`[telegram] ${what} failed: ${errorMessage(e)}`);
  return `${what} failed: Stellar Testnet did not answer, please try again shortly.`;
}

/** Telegram's command menu sends a command without its values: such a command answers with an example. */
async function exampleCard(show: (service: ApiService, args: string[]) => Promise<Omit<BotCard, "command">>, service: ApiService, args: string[], usage: string): Promise<Omit<BotCard, "command">> {
  const shown = await show(service, args);
  return { ...shown, reply: `${shown.reply}\n\n<i>This is an example. ${usage}</i>` };
}

function quoteSources(currency: string, pay: string, confirmed: boolean | undefined): string {
  if (confirmed === false) return "Prices from Reflector; the second source has no fresh price right now";
  if (currency === "EUR" && pay === "EURC") return "Prices from Reflector, checked against Chainlink";
  if (currency === "EUR") return "Prices from Reflector, checked against Chainlink and RedStone";
  return "Prices from Reflector, checked against RedStone";
}

async function quoteCard(service: ApiService, args: string[]): Promise<Omit<BotCard, "command">> {
  if (args.length === 0) return exampleCard(quoteCard, service, ["250", "EUR", "USDC"], "Ask for your own amount: /quote 40 USD XLM");
  if (args.length < 2 || args.length > 3) return card(QUOTE_USAGE);
  let [amountRaw, currencyRaw] = args as [string, string];
  // Accept "/quote EUR 250" as well.
  if (!AMOUNT_RE.test(amountRaw.replace(/,/g, "")) && AMOUNT_RE.test(currencyRaw.replace(/,/g, ""))) {
    [amountRaw, currencyRaw] = [currencyRaw, amountRaw];
  }
  const amount = amountRaw.replace(/,/g, "");
  const currency = currencyRaw.toUpperCase();
  const pay = (args[2] ?? "XLM").toUpperCase();
  if (!AMOUNT_RE.test(amount) || Number(amount) <= 0 || Number(amount) > 1_000_000) {
    return card(`Amount must be a number above 0 and at most 1,000,000 with up to 7 decimals.\n${QUOTE_USAGE}`);
  }
  if (!(CURRENCIES as readonly string[]).includes(currency)) return card(`Invoice currency must be EUR or USD.\n${QUOTE_USAGE}`);
  if (!(PAY_SYMBOLS as readonly string[]).includes(pay)) return card(`Settlement asset must be USDC, EURC or XLM.\n${QUOTE_USAGE}`);
  const problem = payProblem(currency as "EUR" | "USD", pay as PaySymbol);
  if (problem) return card(`${problem}.\n${QUOTE_USAGE}`);
  const q = await service.quote(currency as "EUR" | "USD", amount, pay as PaySymbol);
  const paySymbol = escapeHtml(q.pay_symbol);
  const other = pay === "XLM" ? "USDC" : "XLM";
  return card(
    [
      "<b>Live rate</b>",
      "Stellar Testnet",
      "",
      `<b>${fromE7(q.invoice_amount_e7, 2)} ${currency} = ${fromE7(q.pay_amount_stroops)} ${paySymbol}</b>`,
      `Rate: <code>1 ${currency} = ${fromE7(q.fx_rate_e7)} ${paySymbol}</code>`,
      `Prices: ${escapeHtml(q.invoice_currency)} ${usd(q.invoice_price_e7, 4)}, ${paySymbol} ${usd(q.pay_usd_e7, 4)}`,
      `Invoice value: ${usd(q.invoice_usd_e7)}`,
      "Paidmark adds nothing to the rate, and the network fee is paid for you.",
      `${quoteSources(currency, pay, q.confirmed)}, ${when(q.oracle_timestamp)}, ledger ${escapeHtml(q.ledger_sequence)}`,
    ].join("\n"),
    [[webApp("Create Invoice in Paidmark", "/?tg=1&tab=invoice")], [callback(`Switch to ${other}`, `cb:quote:${amount}:${currency}:${other}`)]],
  );
}

async function invoiceCard(service: ApiService, args: string[]): Promise<Omit<BotCard, "command">> {
  if (args.length === 0) return exampleCard(invoiceCard, service, ["1003"], "Look at another invoice by its number: /invoice &lt;id&gt;");
  if (args.length !== 1 || !/^\d{1,10}$/.test(args[0]!.replace(/^#/, ""))) return card(INVOICE_USAGE);
  const id = Number(args[0]!.replace(/^#/, ""));
  if (id < 1 || id > 2 ** 32) return card(INVOICE_USAGE);
  const { invoice: inv, receipts, liveQuote, txs, milestoneReview } = await service.getInvoice(id);
  const cur = escapeHtml(currencyOf(inv.invoice_currency));
  const sym = escapeHtml(inv.pay_symbol);
  const released = inv.released.filter(Boolean).length;
  const lines = [
    `<b>Invoice #${escapeHtml(inv.id)}</b> [${escapeHtml(statusLabel(inv.status))}]`,
    `Reference: ${escapeHtml(inv.reference)}`,
    `Amount: <b>${fromE7(inv.invoice_amount_e7, 2)} ${cur}</b>, ${inv.status === "Draft" && inv.also_accepts.length ? `payable in ${escapeHtml(acceptedSymbols(inv).join(" or "))}` : `settled in ${sym}`}`,
  ];
  if (inv.status === "Draft") {
    if (liveQuote) lines.push(`Due now: <b>${fromE7(liveQuote.pay_amount_stroops)} ${sym}</b> (live quote, ${pct(inv.max_slippage_bps)} slippage guard)`);
    const stage = payStage(inv);
    if (stage === "early") lines.push(`Paid by ${when(inv.dates.early_until)}, ${pct(inv.dates.early_bps)} of it comes back at once`);
    else if (stage === "late") lines.push(`Overdue since ${when(inv.dates.due_ts)}: the amount includes the ${pct(inv.dates.late_bps)} late fee`);
    else if (inv.dates.due_ts !== "0") lines.push(`Due by ${when(inv.dates.due_ts)}`);
  } else {
    lines.push(
      `Paid in: ${cents(inv.funded_amount)} ${sym}, at 1 ${cur} = ${fromE7(inv.locked_fx_rate_e7, 4)} ${sym}`,
      `Paid to the studio: ${cents(inv.released_amount)} ${sym}`,
    );
    if (inv.refunded_amount !== "0") lines.push(`Back to the client: ${cents(inv.refunded_amount)} ${sym}`);
    const held = BigInt(inv.funded_amount) - BigInt(inv.released_amount) - BigInt(inv.refunded_amount);
    if (held > 0n) lines.push(`Held by the contract: ${cents(held)} ${sym}`);
    if (inv.discount_amount !== "0") lines.push(`Paid early: ${cents(inv.discount_amount)} ${sym} went back to the client`);
    if (inv.late_fee_e7 !== "0") lines.push(`Paid late: includes ${cents(inv.late_fee_e7)} ${cur}`);
  }
  lines.push("", `<b>Milestones</b> (${released} of ${inv.milestones.length} released)`);
  const stateOf = (i: number): string => {
    const review = milestoneReview?.find((r) => r.milestone_index === i);
    if (inv.released[i]) return "released";
    if (Number(review?.opened_at ?? 0) > 0) return "approved, the file is open";
    if (Number(review?.awarded_at ?? 0) > 0) return "approved, the file is opening";
    return review?.disputed ? "disputed" : review && review.delivered_at !== "0" ? "delivered, the client is looking" : "pending";
  };
  inv.milestones.forEach((m, i) => lines.push(`${i + 1}. ${escapeHtml(m.label)} (${pct(m.bps)}): ${stateOf(i)}`));
  lines.push("", `Split: ${inv.splits.map((s) => pct(s.bps)).join(" / ")} across ${inv.splits.length} recipient${inv.splits.length === 1 ? "" : "s"}`);
  // A paid invoice asks for nothing any more.
  if (inv.status === "Draft") lines.push("Pay to (no memo):", `<code>${escapeHtml(inv.muxedAddress)}</code>`);
  if (inv.status !== "Completed" && inv.status !== "Refunded") lines.push(`${inv.status === "Draft" ? "Pay by" : "Runs until"}: ${when(inv.expiry_ts)}`);
  if (receipts.length) lines.push(`Receipts on the ledger: ${receipts.length}`);
  if (txs.funding) lines.push(link(explorerTx(txs.funding), "See the payment on Stellar"));

  const n = escapeHtml(inv.id);
  const buttons: ButtonSpec[][] =
    inv.status === "Completed"
      ? [[webApp(`Open the receipt of #${n}`, `/?receipt=${id}&tg=1`)]]
      : [[webApp(inv.status === "Draft" ? `Pay invoice #${n}` : `Open invoice #${n}`, `/?invoice=${id}&tg=1`)]];
  buttons.push([callback(`Refresh #${n}`, `cb:invoice:${id}`)]);
  return card(lines.join("\n"), buttons);
}

async function statsCard(service: ApiService): Promise<Omit<BotCard, "command">> {
  const s = await service.stats();
  const snap = s.snapshot;
  const r = snap.reflector;
  const hb = s.heartbeat;
  return card(
    [
      "<b>Paidmark in numbers</b>",
      `Stellar Testnet, ledger ${escapeHtml(snap.ledger.sequence)}`,
      "",
      `Passkey accounts: ${snap.passkeyAccounts}`,
      `Invoices: ${snap.invoices.total} total, ${snap.invoices.funded} funded, ${snap.invoices.completed} completed, ${snap.invoices.refunded} refunded`,
      `Milestones released: ${snap.invoices.milestonesReleased}, payments matched afterwards: ${snap.invoices.directReconciliations}`,
      `Paid in so far: <b>${usd(snap.totalSettledUsdE7)}</b>`,
      snap.escrowBalance.every((b) => b.invariantHolds) ? "Every cent in the contract belongs to an invoice" : `The contract holds ${escapeHtml(snap.strandedStroops)} stroops that belong to no invoice`,
      `Contracts stay on the ledger until about ${when(Date.parse(snap.ttl.estimatedExpiry) / 1000)} (${escapeHtml(snap.ttl.status)})`,
      `Prices from Reflector, checked against RedStone and Chainlink: EUR ${usd(r.eur_usd_e7, 4)}, USDC ${usd(r.usdc_usd_e7, 4)}, XLM ${usd(r.xlm_usd_e7, 4)}, ${r.stale ? "old" : "fresh"}; USDC ${r.usdc_depeg_healthy ? "holds" : "has lost"} its dollar, RedStone and Chainlink ${r.diverged ? "disagree" : "agree"}`,
      `Recorded checks: ${hb.passing} of ${hb.recorded + hb.session} passed`,
      "",
      "Fingerprint of these numbers (<code>SHA-256</code>):",
      `<code>${escapeHtml(s.sha256)}</code>`,
    ].join("\n"),
    [[webApp("Open Live Stats & Savings", "/?view=stats&tg=1"), callback("Refresh Stats", "cb:stats")]],
  );
}

/** The first statement of a proof's title, so that all of them fit into one message. */
export function headline(title: string, max = 96): string {
  title = title.replace(/^paidmark-/, "");
  if (title.length <= max) return title;
  const cut = title.slice(0, max + 1).search(/[:;,.]? \S*$/);
  return `${title.slice(0, cut > 0 ? cut : max)}...`;
}

async function proofsCard(service: ApiService): Promise<Omit<BotCard, "command">> {
  const st = await service.state();
  const proofs = st.deployment.proofs;
  const lines = [
    "<b>Transactions you can check</b>",
    `${proofs.length} recorded Stellar Testnet transaction${proofs.length === 1 ? "" : "s"}, now at ledger ${escapeHtml(st.ledger.sequence)}`,
    "",
  ];
  for (const p of proofs) lines.push(`${escapeHtml(p.step)}. ${link(safeHref(p.explorerUrl, p.txHash), headline(p.title))}`);
  if (!proofs.length) lines.push("No proofs recorded in deployments/testnet.json.");
  return card(lines.join("\n"), [[webApp("Open Proof Ledger", "/?tg=1&tab=audit")]]);
}

/**
 * Clamps a reply to Telegram's 4096 character limit, which does not count tags. HTML cards are cut
 * at a line break so no tag is split; a single oversized line is cut by length.
 */
export function clampTelegramText(text: string): string {
  if (text.replace(/<[^>]+>/g, "").length <= TELEGRAM_MAX_TEXT) return text;
  const room = TELEGRAM_MAX_TEXT - 4;
  const cut = text.lastIndexOf("\n", room);
  return `${cut > 0 ? text.slice(0, cut) : text.slice(0, room)}\n...`;
}

/** Computes the HTML card for one message text. Never throws. */
export async function replyForText(service: ApiService, text: string, log: (line: string) => void = console.error): Promise<BotCard> {
  const parsed = parseCommand(text);
  if (!parsed) return { command: null, reply: `Send a command, for example /quote 250 EUR XLM.\n\n${HELP_TEXT}`, buttons: HELP_BUTTONS };
  const { command, args } = parsed;
  try {
    switch (command) {
      case "start":
        return { command, reply: START_TEXT, buttons: START_BUTTONS };
      case "help":
        return { command, reply: HELP_TEXT, buttons: HELP_BUTTONS };
      case "quote":
        return { command, ...(await quoteCard(service, args)) };
      case "invoice":
        return { command, ...(await invoiceCard(service, args)) };
      case "stats":
        return { command, ...(await statsCard(service)) };
      case "proofs":
        return { command, ...(await proofsCard(service)) };
      default:
        return { command, reply: `Unknown command /${escapeHtml(command)}.\n\n${HELP_TEXT}`, buttons: HELP_BUTTONS };
    }
  } catch (e) {
    return { command, reply: failure(e, `/${command}`, log), buttons: [] };
  }
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

export interface TelegramWebhookResult {
  ok: true;
  handled: boolean;
  /** Which kind of update was handled. */
  update: "message" | "callback_query" | null;
  command: string | null;
  /** True when Telegram accepted the `sendMessage` call. */
  delivered: boolean;
  deliveryError: string | null;
  /** True when Telegram accepted the `answerCallbackQuery` call. */
  callbackAnswered: boolean;
  /** HTML card text. */
  reply: string | null;
  parseMode: "HTML" | null;
  /** Every button of the card, bound to the public origin. */
  buttons: ResolvedButton[][];
  /** The `reply_markup` sent (or that would be sent) to Telegram. */
  replyMarkup: InlineKeyboardMarkup | null;
  /** True when the origin is https, so `web_app` buttons are in `replyMarkup`. */
  miniAppButtons: boolean;
}

export interface TelegramStatus {
  bot: string;
  readOnly: true;
  spendsXlm: 0;
  sendsReplies: boolean;
  checksSecret: boolean;
  parseMode: "HTML";
  miniAppSupported: true;
  callbackQueriesSupported: true;
  menuButtonUrl: string;
  miniAppButtons: boolean;
  commands: string[];
  callbacks: string[];
  deepLinks: Record<string, string>;
}

function secretMatches(expected: string, got: string | undefined): boolean {
  if (got === undefined) return false;
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(got).digest();
  return timingSafeEqual(a, b);
}

const unhandled = (update: TelegramWebhookResult["update"] = null): TelegramWebhookResult => ({
  ok: true,
  handled: false,
  update,
  command: null,
  delivered: false,
  deliveryError: null,
  callbackAnswered: false,
  reply: null,
  parseMode: null,
  buttons: [],
  replyMarkup: null,
  miniAppButtons: false,
});

export class TelegramBot {
  private readonly token: string | undefined;
  private readonly secret: string | undefined;
  private readonly publicOrigin: string | undefined;
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly log: (line: string) => void;

  private readonly options: TelegramOptions;

  constructor(
    private readonly service: ApiService,
    opts: TelegramOptions = {},
  ) {
    this.options = opts;
    this.token = opts.botToken || undefined;
    this.secret = opts.webhookSecret || undefined;
    this.publicOrigin = opts.publicOrigin?.replace(/\/+$/, "") || undefined;
    this.apiBase = (opts.apiBase ?? "https://api.telegram.org").replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.sendTimeoutMs ?? 10_000;
    this.log = opts.log ?? ((line) => console.error(line));
  }

  get sendsReplies(): boolean {
    return this.token !== undefined;
  }

  get checksSecret(): boolean {
    return this.secret !== undefined;
  }

  /** `options.publicOrigin` wins over the request origin. */
  originFor(requestOrigin?: string): string {
    return this.publicOrigin ?? requestOrigin ?? "http://127.0.0.1:8788";
  }

  status(requestOrigin?: string): TelegramStatus {
    const origin = this.originFor(requestOrigin);
    return {
      bot: TELEGRAM_BOT_HANDLE,
      readOnly: true,
      spendsXlm: 0,
      sendsReplies: this.sendsReplies,
      checksSecret: this.checksSecret,
      parseMode: "HTML",
      miniAppSupported: true,
      callbackQueriesSupported: true,
      menuButtonUrl: `${origin}/?tg=1`,
      miniAppButtons: isMiniAppOrigin(origin),
      commands: ["/start", "/help", "/quote", "/invoice", "/watch", "/stop", "/stats", "/proofs"],
      callbacks: ["cb:quote:<amount>:<EUR|USD>:<XLM|USDC|EURC>", "cb:invoice:<id>", "cb:stats", "cb:proofs", "cb:help"],
      deepLinks: {
        app: `${origin}/?tg=1`,
        checkout: `${origin}/?invoice=1003&tg=1`,
        receipt: `${origin}/?receipt=1001&tg=1`,
        stats: `${origin}/?view=stats&tg=1`,
        invoiceTab: `${origin}/?tg=1&tab=invoice`,
        proofLedger: `${origin}/?tg=1&tab=audit`,
      },
    };
  }

  /**
   * Throws `HttpError(401)` on a missing or wrong secret header, `ZodError` on
   * a malformed update. `requestOrigin` binds the Mini App buttons unless
   * `options.publicOrigin` is set.
   */
  async handleWebhook(secretHeader: string | undefined, body: unknown, requestOrigin?: string): Promise<TelegramWebhookResult> {
    if (this.secret !== undefined && !secretMatches(this.secret, secretHeader)) {
      throw new HttpError(401, "missing or invalid Telegram webhook secret", "TelegramSecretMismatch");
    }
    const update = telegramUpdateSchema.parse(body);
    const origin = this.originFor(requestOrigin);
    if (update.callback_query) return this.handleCallback(update.callback_query, origin);
    const msg = update.message ?? update.edited_message;
    if (!msg || msg.text === undefined) return unhandled();
    const result = (await this.followCard(msg.text, msg.chat.id)) ?? (await replyForText(this.service, msg.text, this.log));
    return this.deliver("message", result, origin, msg.chat.id, msg.message_id, false);
  }

  /** `/start watch_<id>` (the link on the payment page), `/watch <id>` and `/stop [id]`; null for any other text. */
  private async followCard(text: string, chatId: number): Promise<BotCard | null> {
    const p = parseCommand(text);
    if (!p) return null;
    const fromLink = p.command === "start" ? /^watch_(\d{1,10})$/.exec(p.args[0] ?? "")?.[1] : undefined;
    if (!fromLink && p.command !== "watch" && p.command !== "stop") return null;
    const command = fromLink ? "watch" : p.command;
    const answer = (reply: string, buttons: ButtonSpec[][] = []): BotCard => ({ command, reply, buttons });
    const follow = this.options.follow;
    if (!follow || !this.token) return answer("This server sends no messages.");
    const raw = (fromLink ?? p.args[0] ?? "").replace(/^#/, "");
    const id = /^\d{1,10}$/.test(raw) && Number(raw) > 0 ? Number(raw) : null;
    try {
      if (command === "stop") {
        if (raw && !id) return answer("Usage: /stop &lt;id&gt;, or /stop for every invoice.");
        const n = await follow.stop(chatId, id ?? undefined);
        return answer(n === 0 ? "You were not following any invoice here." : `Done. No more messages about ${id ? `invoice #${id}` : n === 1 ? "that invoice" : `those ${n} invoices`}.`);
      }
      if (!id) return answer("Usage: /watch &lt;id&gt;\nExample: /watch 1003");
      if (!(await follow.start(id, chatId))) return answer(`Invoice #${id} already has as many followers as it can take.`);
      return answer(`You will hear from me here when work on <b>invoice #${id}</b> is delivered and when its money moves. Stop with /stop ${id}.`, [[webApp(`Open Invoice #${id}`, `/?invoice=${id}&tg=1`)]]);
    } catch (e) {
      return answer(failure(e, `/${command}`, this.log));
    }
  }

  /** News for a chat that follows an invoice. Throws when Telegram refuses it. */
  async notify(chatId: number, news: { invoiceId: number; type: string; txHash: string | null }): Promise<void> {
    const line = NEWS[news.type];
    if (!this.token || !line) return;
    const replyMarkup = inlineKeyboard([[webApp(`Open Invoice #${news.invoiceId}`, `/?invoice=${news.invoiceId}&tg=1`)]], this.publicOrigin);
    try {
      await this.call("sendMessage", {
        chat_id: chatId,
        text: `<b>Invoice #${news.invoiceId}</b>\n${line}${news.txHash ? `\n${link(explorerTx(news.txHash), "See it on Stellar")}` : ""}`,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    } catch (e) {
      throw new Error(this.redact(errorMessage(e)));
    }
  }

  private async handleCallback(cb: z.infer<typeof callbackQuery>, origin: string): Promise<TelegramWebhookResult> {
    const text = callbackToCommand(cb.data);
    // Answer first so the button stops spinning while the chain read runs.
    const answered = await this.answerCallback(cb.id, text ? undefined : "This button is no longer available. Send /help.");
    if (!text) return { ...unhandled("callback_query"), callbackAnswered: answered };
    const result = await replyForText(this.service, text, this.log);
    return this.deliver("callback_query", result, origin, cb.message?.chat.id ?? cb.from?.id, undefined, answered);
  }

  private async deliver(
    kind: "message" | "callback_query",
    result: BotCard,
    origin: string,
    chatId: number | undefined,
    replyTo: number | undefined,
    callbackAnswered: boolean,
  ): Promise<TelegramWebhookResult> {
    const text = clampTelegramText(result.reply);
    const replyMarkup = inlineKeyboard(result.buttons, origin);
    let delivered = false;
    let deliveryError: string | null = null;
    if (this.token && chatId !== undefined) {
      try {
        await this.call("sendMessage", {
          chat_id: chatId,
          text,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
        delivered = true;
      } catch (e) {
        deliveryError = this.redact(errorMessage(e));
        this.log(`[telegram] sendMessage failed: ${deliveryError}`);
      }
    }
    return {
      ok: true,
      handled: true,
      update: kind,
      command: result.command,
      delivered,
      deliveryError,
      callbackAnswered,
      reply: text,
      parseMode: "HTML",
      buttons: resolveButtons(result.buttons, origin),
      replyMarkup,
      miniAppButtons: isMiniAppOrigin(origin),
    };
  }

  /** Best effort: a failed answer is logged (token scrubbed) and never fails the update. */
  private async answerCallback(id: string, text?: string): Promise<boolean> {
    if (!this.token) return false;
    try {
      await this.call("answerCallbackQuery", { callback_query_id: id, ...(text ? { text } : {}) });
      return true;
    } catch (e) {
      this.log(`[telegram] answerCallbackQuery failed: ${this.redact(errorMessage(e))}`);
      return false;
    }
  }

  private redact(s: string): string {
    return this.token ? s.split(this.token).join("<bot-token>") : s;
  }

  private async call(method: "sendMessage" | "answerCallbackQuery", payload: Record<string, unknown>): Promise<void> {
    const send = () =>
      this.fetchImpl(`${this.apiBase}/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    // Telegram does not deliver the update again, so a dropped connection would leave the user without
    // an answer. fetch reports one as a TypeError; the reason is in its cause.
    let res: Awaited<ReturnType<typeof send>> | undefined;
    for (let left = 2; !res; left--) {
      try {
        res = await send();
      } catch (e) {
        if (!(e instanceof TypeError)) throw e;
        const cause = e.cause as NodeJS.ErrnoException | undefined;
        if (left === 0) throw new Error(`${e.message}: ${cause?.code ?? cause?.message ?? "no reason given"}`);
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    const j = (await res.json().catch(() => null)) as { ok?: boolean; description?: string } | null;
    if (!res.ok || !j?.ok) throw new Error(`Telegram API ${res.status}: ${j?.description ?? "no description"}`);
  }
}
