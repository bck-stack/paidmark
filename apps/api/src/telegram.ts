/**
 * Optional Telegram bot for Waybill (read-only, 0 XLM).
 *
 * `POST /api/telegram/webhook` receives Telegram updates. When
 * `WAYBILL_TELEGRAM_WEBHOOK_SECRET` is set, the request must carry the same
 * value in `X-Telegram-Bot-Api-Secret-Token` (compared in constant time).
 * Replies go out through the Telegram Bot API `sendMessage` method only when
 * `WAYBILL_TELEGRAM_BOT_TOKEN` is set; without a token the endpoint answers
 * with the reply text so it can be tested locally. Every command is backed by
 * the same live service as the web app.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { WaybillContractError, errorMessage, explorerTx, fromE7, symbolToCurrency } from "@waybill/sdk";
import { z } from "zod";
import { HttpError, type ApiService } from "./types.js";

/** Header Telegram sends when `setWebhook` was called with `secret_token`. */
export const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";
/** Telegram's limit for one text message. */
export const TELEGRAM_MAX_TEXT = 4096;

const TOKEN_RE = /^\d{5,16}:[A-Za-z0-9_-]{30,64}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{1,256}$/;
const AMOUNT_RE = /^\d{1,9}(\.\d{1,7})?$/;
const CURRENCIES = ["EUR", "USD"] as const;
const PAY_SYMBOLS = ["XLM", "USDC"] as const;

export interface TelegramOptions {
  /** Bot API token. Replies are only sent when it is set. */
  botToken?: string;
  /** Expected `X-Telegram-Bot-Api-Secret-Token` value; unset disables the check. */
  webhookSecret?: string;
  /** Bot API base URL (tests point it elsewhere). */
  apiBase?: string;
  /** Injected for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Send timeout in milliseconds. */
  sendTimeoutMs?: number;
  log?: (line: string) => void;
}

export interface TelegramConfig {
  botToken?: string;
  webhookSecret?: string;
  warnings: string[];
}

/**
 * Reads the two optional env vars. A malformed token disables delivery; a
 * malformed secret is still enforced (fail closed), with a warning.
 */
export function telegramConfigFromEnv(env: Record<string, string | undefined>): TelegramConfig {
  const warnings: string[] = [];
  const token = env.WAYBILL_TELEGRAM_BOT_TOKEN?.trim() || undefined;
  const secret = env.WAYBILL_TELEGRAM_WEBHOOK_SECRET?.trim() || undefined;
  let botToken: string | undefined;
  if (token) {
    if (TOKEN_RE.test(token)) botToken = token;
    else warnings.push("WAYBILL_TELEGRAM_BOT_TOKEN does not look like a Bot API token; Telegram replies are disabled");
  }
  if (secret && !SECRET_RE.test(secret)) {
    warnings.push("WAYBILL_TELEGRAM_WEBHOOK_SECRET should be 1 to 256 characters of A-Z, a-z, 0-9, _ or -; Telegram will reject it in setWebhook");
  }
  if (botToken && !secret) {
    warnings.push("WAYBILL_TELEGRAM_BOT_TOKEN is set without WAYBILL_TELEGRAM_WEBHOOK_SECRET; anyone can post updates to /api/telegram/webhook");
  }
  return { botToken, webhookSecret: secret, warnings };
}

const chatMessage = z
  .object({
    message_id: z.number().int(),
    chat: z.object({ id: z.number().int() }).passthrough(),
    text: z.string().max(TELEGRAM_MAX_TEXT).optional(),
  })
  .passthrough();

export const telegramUpdateSchema = z
  .object({
    update_id: z.number().int(),
    message: chatMessage.optional(),
    edited_message: chatMessage.optional(),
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

export const HELP_TEXT = [
  "Waybill bot (Stellar Testnet, read-only, 0 XLM spent)",
  "",
  "/quote <amount> <EUR|USD> [XLM|USDC] - live Reflector FX quote, e.g. /quote 250 EUR XLM",
  "/invoice <id> - live invoice status, e.g. /invoice 1003",
  "/stats - cumulative on-chain stats and the live heartbeat",
  "/proofs - recorded proof transactions with explorer links",
  "/help - this list",
].join("\n");

export const START_TEXT = [
  "Welcome to Waybill.",
  "Bill in EUR or USD, get paid in XLM or USDC at a per-invoice W... address with no memo, gasless for the payer, settled in about 5 seconds on Stellar Testnet.",
  "",
  HELP_TEXT,
].join("\n");

const QUOTE_USAGE = "Usage: /quote <amount> <EUR|USD> [XLM|USDC]\nExample: /quote 250 EUR XLM";
const INVOICE_USAGE = "Usage: /invoice <id>\nExample: /invoice 1003";

const isoSeconds = (secs: string | number): string => {
  const n = Number(secs);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString().replace(/\.\d{3}Z$/, "Z") : "unknown";
};
const usd = (e7: string, digits = 2): string => `$${fromE7(e7, digits)}`;
const currencyOf = (symbol: string): string => symbolToCurrency(symbol) ?? symbol;
const pct = (bps: number): string => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;

function failure(e: unknown, what: string, log: (line: string) => void): string {
  if (e instanceof HttpError) return `${what} failed: ${e.message}`;
  if (e instanceof WaybillContractError) {
    return e.errorName ? `${what} failed: contract error ${e.errorName} (#${e.code})` : `${what} failed: ${e.message}`;
  }
  log(`[telegram] ${what} failed: ${errorMessage(e)}`);
  return `${what} failed: Stellar Testnet did not answer, please try again shortly.`;
}

async function quoteReply(service: ApiService, args: string[]): Promise<string> {
  if (args.length < 2 || args.length > 3) return QUOTE_USAGE;
  let [amountRaw, currencyRaw] = args as [string, string];
  // Accept "/quote EUR 250" as well.
  if (!AMOUNT_RE.test(amountRaw.replace(/,/g, "")) && AMOUNT_RE.test(currencyRaw.replace(/,/g, ""))) {
    [amountRaw, currencyRaw] = [currencyRaw, amountRaw];
  }
  const amount = amountRaw.replace(/,/g, "");
  const currency = currencyRaw.toUpperCase();
  const pay = (args[2] ?? "XLM").toUpperCase();
  if (!AMOUNT_RE.test(amount) || Number(amount) <= 0 || Number(amount) > 1_000_000) {
    return `Amount must be a number above 0 and at most 1,000,000 with up to 7 decimals.\n${QUOTE_USAGE}`;
  }
  if (!(CURRENCIES as readonly string[]).includes(currency)) return `Invoice currency must be EUR or USD.\n${QUOTE_USAGE}`;
  if (!(PAY_SYMBOLS as readonly string[]).includes(pay)) return `Settlement asset must be XLM or USDC.\n${QUOTE_USAGE}`;
  const q = await service.quote(currency as "EUR" | "USD", amount, pay as "XLM" | "USDC");
  return [
    "Live Reflector quote (Stellar Testnet)",
    `${fromE7(q.invoice_amount_e7, 2)} ${currency} = ${fromE7(q.pay_amount_stroops)} ${q.pay_symbol}`,
    `Rate: 1 ${currency} = ${fromE7(q.fx_rate_e7)} ${q.pay_symbol}`,
    `Prices: ${q.invoice_currency} ${usd(q.invoice_price_e7, 4)}, ${q.pay_symbol} ${usd(q.pay_usd_e7, 4)}`,
    `Invoice value: ${usd(q.invoice_usd_e7)}`,
    `Oracle time ${isoSeconds(q.oracle_timestamp)}, ledger ${q.ledger_sequence}`,
    "Payer gas fee: 0 XLM (FeeBumpTransaction sponsor), FX markup: 0%",
  ].join("\n");
}

async function invoiceReply(service: ApiService, args: string[]): Promise<string> {
  if (args.length !== 1 || !/^\d{1,10}$/.test(args[0]!.replace(/^#/, ""))) return INVOICE_USAGE;
  const id = Number(args[0]!.replace(/^#/, ""));
  if (id < 1 || id > 2 ** 32) return INVOICE_USAGE;
  const { invoice: inv, receipts, liveQuote, txs } = await service.getInvoice(id);
  const cur = currencyOf(inv.invoice_currency);
  const released = inv.released.filter(Boolean).length;
  const lines = [
    `Invoice #${inv.id}: ${inv.status}`,
    `Reference: ${inv.reference}`,
    `Amount: ${fromE7(inv.invoice_amount_e7, 2)} ${cur}, settled in ${inv.pay_symbol}`,
  ];
  if (inv.status === "Draft") {
    if (liveQuote) lines.push(`Due now: ${fromE7(liveQuote.pay_amount_stroops)} ${inv.pay_symbol} (live quote, ${pct(inv.max_slippage_bps)} slippage guard)`);
  } else {
    lines.push(
      `Funded: ${fromE7(inv.funded_amount)} ${inv.pay_symbol} via ${inv.funding_method} at 1 ${cur} = ${fromE7(inv.locked_fx_rate_e7)} ${inv.pay_symbol}`,
      `Released: ${fromE7(inv.released_amount)} ${inv.pay_symbol}, refunded: ${fromE7(inv.refunded_amount)} ${inv.pay_symbol}`,
    );
  }
  lines.push(`Milestones released: ${released} of ${inv.milestones.length}`);
  inv.milestones.forEach((m, i) => lines.push(`  ${i + 1}. ${m.label} (${pct(m.bps)})${inv.released[i] ? ": released" : ""}`));
  lines.push(`Split: ${inv.splits.map((s) => pct(s.bps)).join(" / ")} across ${inv.splits.length} recipient${inv.splits.length === 1 ? "" : "s"}`);
  lines.push(`Pay to (no memo): ${inv.muxedAddress}`);
  lines.push(`Expires: ${isoSeconds(inv.expiry_ts)}`);
  if (receipts.length) lines.push(`On-chain receipts: ${receipts.length}`);
  if (txs.funding) lines.push(`Funding tx: ${explorerTx(txs.funding)}`);
  return lines.join("\n");
}

async function statsReply(service: ApiService): Promise<string> {
  const s = await service.stats();
  const snap = s.snapshot;
  const r = snap.reflector;
  const hb = s.heartbeat;
  return [
    `Waybill live stats (Stellar Testnet, ledger ${snap.ledger.sequence})`,
    `Passkey accounts: ${snap.passkeyAccounts}`,
    `Invoices: ${snap.invoices.total} total, ${snap.invoices.funded} funded, ${snap.invoices.completed} completed, ${snap.invoices.refunded} refunded`,
    `Milestones released: ${snap.invoices.milestonesReleased}, direct reconciliations: ${snap.invoices.directReconciliations}`,
    `Total settled: ${usd(snap.totalSettledUsdE7)}`,
    `Stranded: ${snap.strandedStroops} stroops${snap.escrowBalance.every((b) => b.invariantHolds) ? " (invariant holds)" : " (invariant BROKEN)"}`,
    `TTL: ${snap.ttl.status}, about ${snap.ttl.estimatedExpiry} (${snap.ttl.ledgersRemaining.toLocaleString("en-US")} ledgers left)`,
    `Reflector: EURC ${usd(r.eurc_usd_e7, 4)}, USDC ${usd(r.usdc_usd_e7, 4)}, XLM ${usd(r.xlm_usd_e7, 4)} (${r.stale ? "stale" : "fresh"}, USDC peg ${r.usdc_depeg_healthy ? "healthy" : "unhealthy"})`,
    `Heartbeat: ${hb.passing}/${hb.recorded} recorded runs passing, ${hb.validFingerprints} valid SHA-256 fingerprints`,
    `Snapshot SHA-256: ${s.sha256}`,
  ].join("\n");
}

async function proofsReply(service: ApiService): Promise<string> {
  const st = await service.state();
  const proofs = st.deployment.proofs;
  const lines = [`Waybill proof transactions (Stellar Testnet, now at ledger ${st.ledger.sequence})`];
  for (const p of proofs) lines.push(`${p.step}. ${p.title}`, `   ${p.explorerUrl || explorerTx(p.txHash)}`);
  if (!proofs.length) lines.push("No proofs recorded in deployments/testnet.json.");
  return lines.join("\n");
}

export function clampTelegramText(text: string): string {
  return text.length <= TELEGRAM_MAX_TEXT ? text : `${text.slice(0, TELEGRAM_MAX_TEXT - 4)}\n...`;
}

/** Computes the reply for one message text. Never throws. */
export async function replyForText(service: ApiService, text: string, log: (line: string) => void = console.error): Promise<{ command: string | null; reply: string }> {
  const parsed = parseCommand(text);
  if (!parsed) return { command: null, reply: `Send a command, for example /quote 250 EUR XLM.\n\n${HELP_TEXT}` };
  const { command, args } = parsed;
  try {
    switch (command) {
      case "start":
        return { command, reply: START_TEXT };
      case "help":
        return { command, reply: HELP_TEXT };
      case "quote":
        return { command, reply: await quoteReply(service, args) };
      case "invoice":
        return { command, reply: await invoiceReply(service, args) };
      case "stats":
        return { command, reply: await statsReply(service) };
      case "proofs":
        return { command, reply: await proofsReply(service) };
      default:
        return { command, reply: `Unknown command /${command}.\n\n${HELP_TEXT}` };
    }
  } catch (e) {
    return { command, reply: failure(e, `/${command}`, log) };
  }
}

export interface TelegramWebhookResult {
  ok: true;
  handled: boolean;
  command: string | null;
  /** True when Telegram accepted the `sendMessage` call. */
  delivered: boolean;
  deliveryError: string | null;
  reply: string | null;
}

function secretMatches(expected: string, got: string | undefined): boolean {
  if (got === undefined) return false;
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(got).digest();
  return timingSafeEqual(a, b);
}

export class TelegramBot {
  private readonly token: string | undefined;
  private readonly secret: string | undefined;
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly log: (line: string) => void;

  constructor(
    private readonly service: ApiService,
    opts: TelegramOptions = {},
  ) {
    this.token = opts.botToken || undefined;
    this.secret = opts.webhookSecret || undefined;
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

  /** Throws `HttpError(401)` on a missing or wrong secret header, `ZodError` on a malformed update. */
  async handleWebhook(secretHeader: string | undefined, body: unknown): Promise<TelegramWebhookResult> {
    if (this.secret !== undefined && !secretMatches(this.secret, secretHeader)) {
      throw new HttpError(401, "missing or invalid Telegram webhook secret", "TelegramSecretMismatch");
    }
    const update = telegramUpdateSchema.parse(body);
    const msg = update.message ?? update.edited_message;
    if (!msg || msg.text === undefined) {
      return { ok: true, handled: false, command: null, delivered: false, deliveryError: null, reply: null };
    }
    const { command, reply } = await replyForText(this.service, msg.text, this.log);
    const text = clampTelegramText(reply);
    let delivered = false;
    let deliveryError: string | null = null;
    if (this.token) {
      try {
        await this.sendMessage(msg.chat.id, text, msg.message_id);
        delivered = true;
      } catch (e) {
        deliveryError = this.redact(errorMessage(e));
        this.log(`[telegram] sendMessage failed: ${deliveryError}`);
      }
    }
    return { ok: true, handled: true, command, delivered, deliveryError, reply: text };
  }

  private redact(s: string): string {
    return this.token ? s.split(this.token).join("<bot-token>") : s;
  }

  private async sendMessage(chatId: number, text: string, replyTo: number): Promise<void> {
    const res = await this.fetchImpl(`${this.apiBase}/bot${this.token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        reply_parameters: { message_id: replyTo, allow_sending_without_reply: true },
        link_preview_options: { is_disabled: true },
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const j = (await res.json().catch(() => null)) as { ok?: boolean; description?: string } | null;
    if (!res.ok || !j?.ok) throw new Error(`Telegram API ${res.status}: ${j?.description ?? "no description"}`);
  }
}
