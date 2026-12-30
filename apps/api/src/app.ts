import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { EMBED_LOCKED_PATH, EMBED_SCRIPT_PATH, FIELD, PARCEL_MAX_FILE_BYTES, PARCEL_MAX_SAMPLES, PARCEL_MAX_SAMPLES_BYTES, PARCEL_PIECE_BYTES, PAY_SYMBOLS, STELLAR_TESTNET, StrKey, TESTNET_SECOND_RPC_URL, PaidmarkContractError, TESTNET, errorMessage, hexToBytes, normalizeDomain, recoveryCspFromHtml, paidmarkButtonScript, priceTagHash, priceTagProblem, sellerToml, tagLinkSecret, type LockedSale, type SellerCheck } from "@paidmark/sdk";
import { z } from "zod";
import type { Autopay } from "./autopay.js";
import type { SellerDomains } from "./seller.js";
import { SwrCache } from "./cache.js";
import { DEMO_STUDIO, endpointProblem, type DeliveryEngine } from "./delivery.js";
import type { DemoStudio } from "./demo-studio.js";
import type { ReadyDesk } from "./ready-desk.js";
import { PARCEL_BODY_LIMIT, lockedSale, type ParcelDesk } from "./parcels.js";
import { pageFor } from "./page.js";
import { TELEGRAM_BOT_HANDLE, type DiscoveryInvoice, type DiscoveryProof, discoveryDocument, llmsTxt, requestOrigin } from "./discovery.js";
import { type ErrorReporter, clientErrors, logRequests, reportFailedResponses } from "./monitoring.js";
import { TELEGRAM_SECRET_HEADER, TelegramBot, type TelegramOptions } from "./telegram.js";
import { HttpError, dateMoments, type ApiService, type FundFromBoxResult, type RequoteResult, type StateInfo } from "./types.js";
import { WEBHOOK_EVENT_HEADER, WEBHOOK_SIGNATURE_HEADER, WebhookHub, type EmitInput } from "./webhooks.js";

const hex = (bytes?: number) =>
  z
    .string()
    .regex(/^[0-9a-fA-F]+$/, "must be hex")
    .refine((s) => s.length % 2 === 0, "must have an even length")
    .refine((s) => bytes === undefined || s.length === bytes * 2, `must be ${bytes} bytes`);

const address = z
  .string()
  .refine((s) => StrKey.isValidEd25519PublicKey(s) || StrKey.isValidContract(s), "must be a G... or C... address");

/** A number of the BN254 field, in decimal digits. */
const fieldElement = z.string().regex(/^\d{1,77}$/, "must be a field element").refine((s) => BigInt(s) < FIELD, "must be a field element");

const decimal = z
  .string()
  .regex(/^\d{1,9}(\.\d{1,7})?$/, "must be a positive decimal with at most 7 fraction digits")
  .refine((s) => Number(s) > 0, "must be greater than 0");

/** WebAuthn RP ID: a host name such as `localhost` or `pay.example.com`. */
const rpId = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/, "must be a host name");

const sigShape = {
  signatureHex64: hex(64),
  authenticatorDataHex: hex().refine((s) => s.length >= 74 && s.length <= 2048, "must be 37 to 1024 bytes"),
  clientDataJsonBase64: z.string().min(16).max(1400).regex(/^[A-Za-z0-9+/=_-]+$/, "must be base64"),
};

/** Days from now on an invoice; a fraction down to a minute lets a visitor see a date pass. */
const days = z.number().min(1 / 1440).max(89);
/** Unix seconds, for a last day that a document names. */
const moment = z.number().int().positive();

/** Where the studio's server wants to hear about the invoice: an https address, or the built-in demo studio. */
const webhookUrl = z
  .string()
  .trim()
  .max(500)
  .superRefine((s, ctx) => {
    const problem = s === DEMO_STUDIO ? null : endpointProblem(s);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  })
  .optional();

export const schemas = {
  priceTag: z.object({
    v: z.literal(1),
    networkPassphrase: z.string().max(128),
    escrow: z.string().max(64),
    seller: z.string().max(64),
    payTo: address,
    name: z.string().trim().min(1).max(64),
    currency: z.enum(["EUR", "USD"]),
    amount: decimal.refine((s) => Number(s) <= 1_000_000, "must be at most 1,000,000"),
    pay: z.enum(PAY_SYMBOLS),
    notify: webhookUrl.nullable().transform((u) => u ?? null),
    until: z.number().int().positive().nullable(),
    signature: z.string().max(128),
  }),
  booksPage: z.object({ after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(200).default(100) }),
  quote: z.object({
    currency: z.enum(["EUR", "USD"]),
    amount: decimal,
    pay: z.enum(PAY_SYMBOLS),
  }),
  invoiceId: z.coerce.number().int().min(1).max(2 ** 32),
  deployPasskey: z.object({
    credentialIdHex: hex().refine((s) => s.length >= 2 && s.length <= 2046, "must be 1 to 1023 bytes"),
    publicKeyHex65: hex(65).refine((s) => s.toLowerCase().startsWith("04"), "must be an uncompressed P-256 key (04...)"),
    fundTestXlm: z.boolean().default(true),
    /** Open invoice the new account is about to pay: the account starts with its amount instead of XLM. */
    payInvoiceId: z.number().int().min(1).max(2 ** 32).optional(),
    payWith: z.enum(PAY_SYMBOLS).optional(),
    rpId: rpId.optional(),
    /** Attach the API's guardian key as the CAP-71 recovery guardian. */
    enableGuardian: z.boolean().optional(),
    /** Explicit CAP-71 recovery guardian. */
    guardian: address.optional(),
    /** Up to 30 days in which the owner can stop a new key that the guardian proposes. */
    recoveryDelaySecs: z.number().int().min(0).max(30 * 86_400).optional(),
    /** Accept only signatures made with a fingerprint, a face or a PIN. */
    requireVerification: z.boolean().optional(),
  }),
  passkeyOnly: z.object({ accountId: z.string().refine((s) => StrKey.isValidContract(s), "must be a C... passkey account") }),
  passkeyAccount: z.string().refine((s) => StrKey.isValidContract(s), "must be a C... passkey account"),
  recoverPasskey: z.object({
    accountId: z.string().refine((s) => StrKey.isValidContract(s), "must be a C... passkey account"),
    newCredentialId: hex().refine((s) => s.length >= 2 && s.length <= 2046, "must be 1 to 1023 bytes"),
    newPublicKey: hex(65).refine((s) => s.toLowerCase().startsWith("04"), "must be an uncompressed P-256 key (04...)"),
    newRpId: rpId.optional(),
    recoveryCode: z.string().trim().regex(/^[0-9a-fA-F]{32}$/, "must be the 32-character recovery code"),
  }),
  verifyPasskey: z
    .object({
      accountAddress: z.string().refine((s) => StrKey.isValidContract(s), "must be a C... contract address").optional(),
      publicKeyHex65: hex(65).optional(),
      rpId: rpId.optional(),
      challengeHex32: hex(32),
      ...sigShape,
    })
    .refine((v) => v.accountAddress || v.publicKeyHex65, "accountAddress or publicKeyHex65 is required"),
  invoiceFields: z.object({
    reference: z.string().trim().min(1).max(64),
    currency: z.enum(["EUR", "USD"]),
    amount: decimal.refine((s) => Number(s) <= 1_000_000, "must be at most 1,000,000"),
    pay: z.enum(PAY_SYMBOLS),
    slippageBps: z.number().int().min(0).max(1000).default(150),
    expiryDays: z.number().int().min(1).max(90).default(30),
    milestones: z
      .array(z.object({ label: z.string().trim().min(1).max(64), bps: z.number().int().min(1).max(10_000) }))
      .min(1)
      .max(5),
    splits: z.array(z.object({ recipient: address, bps: z.number().int().min(1).max(10_000) })).min(1).max(5).optional(),
    /** Further tokens the client may pay in; a euro invoice takes EURC and USDC when absent. */
    alsoAccept: z.array(z.enum(PAY_SYMBOLS)).max(3).optional(),
    /** Who decides a dispute, fixed for the life of the invoice. Without one the two sides agree or the deadline settles it. */
    arbiter: address.nullable().optional(),
    /** Hours a dispute may stay undecided, then the contractor's part of the milestone. */
    decisionHours: z.number().int().min(1).max(720).optional(),
    undecidedBps: z.number().int().min(0).max(10_000).optional(),
    /** Early payment discount: until when, counted in days from now, and how much of the payment goes back. */
    earlyDays: days.optional(),
    earlyUntil: moment.optional(),
    earlyBps: z.number().int().min(1).max(2500).optional(),
    /** Due date in days from now, and the fee a later payment adds once. */
    dueDays: days.optional(),
    dueAt: moment.optional(),
    lateBps: z.number().int().min(0).max(2500).optional(),
    /** SHA-256 of the invoice document the seller already issued; only this hash is sent. */
    documentHash: hex(32).optional(),
    payer: address.nullable().optional(),
    webhookUrl,
  }),
  studioSwitch: z.object({ online: z.boolean() }),
  /** `spoiled`: an invoice whose studio delivers a broken file, to watch the money come back. */
  readyLend: z.object({ rpId, kind: z.enum(["sound", "spoiled"]).default("sound") }),
  readyTake: z.object({ ticket: z.string().min(1).max(64), credentialIdHex: hex().refine((s) => s.length >= 2 && s.length <= 2046, "must be 1 to 1023 bytes"), publicKeyHex65: hex(65).refine((s) => s.toLowerCase().startsWith("04"), "must be an uncompressed P-256 key (04...)") }),
  deliver: z
    .object({ fileHash: hex(32), keyHash: hex(32).optional(), piecesRoot: hex(32).optional() })
    .refine((d) => !d.keyHash === !d.piecesRoot, "a locked file needs both keyHash and piecesRoot"),
  arbitrate: z.object({ milestoneIndex: z.number().int().min(0).max(4), payStudio: z.boolean() }),
  resolve: z.object({ payStudio: z.boolean() }),
  offer: z.object({ side: z.enum(["client", "studio"]), studioBps: z.number().int().min(0).max(10_000).nullable() }),
  seal: z.object({ side: z.enum(["client", "studio"]), seal: hex(32).nullable() }),
  openOffer: z.object({ side: z.enum(["client", "studio"]), studioBps: z.number().int().min(0).max(10_000), salt: hex(32) }),
  payWith: z.object({ pay: z.enum(PAY_SYMBOLS).optional() }),
  linkSecret: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/).optional(),
  sample: z.object({ sample: z.number().int().min(0).max(PARCEL_MAX_SAMPLES - 1) }),
  sampleKeys: z.object({ sample: z.number().int().min(0).max(PARCEL_MAX_SAMPLES - 1), keys: z.array(hex(32)).min(1).max(PARCEL_MAX_FILE_BYTES / PARCEL_PIECE_BYTES) }),
  fileKey: z.object({ keyHex: hex(32) }),
  settle: z.object({ secret: hex(32).optional() }),
  badPiece: z.object({
    piece: z.number().int().min(0).max(2 ** 14),
    sealed: z.string().max(5_464).regex(/^[A-Za-z0-9+/]+=*$/, "must be base64"),
    plainHash: hex(32),
    path: z.array(hex(32)).max(14),
  }),
  fundPrepare: z.object({ payer: address, pay: z.enum(PAY_SYMBOLS).optional() }),
  incomeCount: z.object({ owner: fieldElement, invoices: z.array(z.number().int().positive()).min(1).max(10) }),
  incomeProof: z.object({
    minUsdE7: z.string().regex(/^[1-9]\d{0,18}$/, "must be a positive whole number"),
    since: z.number().int().min(0),
    minPayers: z.number().int().min(1).max(32),
    nullifier: fieldElement,
    purposeHex: hex(32),
    root: fieldElement,
    proof: z.object({ a: hex(64), b: hex(128), c: hex(64) }),
  }),
  statementId: z.coerce.number().int().positive().max(1e12),
  sellerSubmit: z.object({ prepareId: z.string().uuid(), ...sigShape }),
  sellerSubmitCreate: z.object({ prepareId: z.string().uuid(), ...sigShape, webhookUrl }),
  releasePrepare: z.object({ milestoneIndex: z.number().int().min(0).max(4), confirmHash: hex(32).optional() }),
  milestoneIndex: z.coerce.number().int().min(0).max(4),
  releaseDemo: z.object({ milestoneIndex: z.number().int().min(0).max(4), mode: z.literal("demo").default("demo") }),
  submit: z.object({ requestId: z.string().uuid(), ...sigShape }),
  /** A passkey assertion, or the signature a wallet extension made for a classic account. */
  submitAny: z.union([
    z.object({ requestId: z.string().uuid(), ...sigShape }),
    z.object({ requestId: z.string().uuid(), walletSignatureBase64: z.string().regex(/^[A-Za-z0-9+/]{86}==$/, "must be a base64 64-byte signature") }),
  ]),
  refund: z.object({ execute: z.boolean().default(false), cancelCode: z.string().max(128).optional() }),
  cancel: z.object({ cancelCode: z.string().max(128).optional() }),
  reconcile: z.object({ payer: address.optional(), pay: z.enum(PAY_SYMBOLS).optional() }),
  boxPayer: z.object({ payer: address, pay: z.enum(PAY_SYMBOLS).optional() }),
  heldShare: z.object({ recipient: address }),
  sellerCheck: z.object({
    account: address,
    domain: z
      .string()
      .max(300)
      .transform((s, ctx) => {
        const d = normalizeDomain(s);
        if (!d) ctx.addIssue({ code: "custom", message: "must be a public domain name such as studio.example" });
        return d;
      })
      .optional(),
    fresh: z.literal("1").optional(),
  }),
  autopayPayer: z.object({ payer: z.string().refine((s) => StrKey.isValidContract(s), "must be a C... passkey account"), pay: z.enum(PAY_SYMBOLS).optional() }),
  fundFromBox: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("demo-wallet"), tooMuch: z.boolean().optional(), pay: z.enum(PAY_SYMBOLS).optional() }),
    z.object({ mode: z.literal("already-sent"), payer: address }),
  ]),
  webhookVerify: z.object({
    payloadJson: z.string().min(1).max(16_384),
    signatureHeader: z.string().max(256),
  }),
  webhookTest: z.object({ invoiceId: z.number().int().min(1).max(2 ** 32).default(1003) }),
  refundUnallocated: z.object({ payer: address, pay: z.enum(PAY_SYMBOLS).optional() }),
  anchorChallenge: z.object({ account: z.string().refine((s) => StrKey.isValidContract(s), "must be a C... passkey account") }),
  anchorToken: z.object({
    account: z.string().refine((s) => StrKey.isValidContract(s), "must be a C... passkey account"),
    authorizationEntries: z.string().min(16).max(16_384).regex(/^[A-Za-z0-9+/=]+$/, "must be base64 XDR"),
    validUntilLedger: z.number().int().min(1).max(2 ** 32 - 1),
    challengeHex32: hex(32).optional(),
    ...sigShape,
  }),
  anchorInteractive: z.object({
    kind: z.enum(["deposit", "withdraw"]),
    token: z.string().min(16).max(4096).regex(/^[A-Za-z0-9._-]+$/, "must be a JWT"),
    account: z.string().refine((s) => StrKey.isValidContract(s), "must be a C... passkey account"),
    assetCode: z.enum(["USDC"]).default("USDC"),
    amount: z.string().regex(/^\d{1,6}(\.\d{1,7})?$/).optional(),
  }),
  anchorTransaction: z.object({
    token: z.string().min(16).max(4096).regex(/^[A-Za-z0-9._-]+$/, "must be a JWT"),
    id: z.string().uuid(),
  }),
  cctpDomain: z.coerce.number().int().min(0).max(100),
  cctpTxHash: z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/, "must be a 32-byte hex transaction hash"),
  cctpReceive: z.object({
    message: z.string().regex(/^(0x)?[0-9a-fA-F]+$/).min(300).max(8192),
    attestation: z.string().regex(/^(0x)?[0-9a-fA-F]+$/).min(130).max(8192),
  }),
  cctpReturnPrepare: z.object({
    account: z.string().refine((s) => StrKey.isValidContract(s), "must be a C... passkey account"),
    destinationDomain: z.number().int().min(0).max(100),
    evmRecipient: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be a 20-byte 0x... EVM address"),
    amountStroops: z.string().regex(/^[1-9]\d{0,17}$/, "must be positive stroops"),
    maxFeeStroops: z.string().regex(/^\d{1,18}$/).optional(),
  }),
};

/** `create_invoice` signed by the seller's own passkey account (`creatorAccount` becomes the on-chain creator). */
/** The discount ends before the due date, and both lie inside the life of the invoice. */
function datesFit(v: { earlyDays?: number; earlyUntil?: number; earlyBps?: number; dueDays?: number; dueAt?: number; lateBps?: number; expiryDays: number }, ctx: z.RefinementCtx): void {
  const wrong = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (v.earlyDays !== undefined && v.earlyUntil !== undefined) wrong("earlyUntil", "give earlyDays or earlyUntil, not both");
  if (v.dueDays !== undefined && v.dueAt !== undefined) wrong("dueAt", "give dueDays or dueAt, not both");
  const now = Math.floor(Date.now() / 1000);
  const { early, due } = dateMoments(v, now);
  const expiry = now + v.expiryDays * 86_400;
  if ((early === 0) !== (v.earlyBps === undefined)) wrong("earlyDays", "earlyDays and earlyBps belong together");
  if (v.lateBps && due === 0) wrong("dueDays", "a late fee needs dueDays");
  if (due !== 0 && due <= now) wrong("dueAt", "must be in the future");
  if (early !== 0 && early <= now) wrong("earlyUntil", "must be in the future");
  if (due >= expiry) wrong("dueDays", "must be before the invoice expires");
  if (early > (due || early) || early >= expiry) wrong("earlyDays", "must not be after the due date");
}

export const createInvoiceSchema = schemas.invoiceFields.superRefine(datesFit);

export const prepareCreateSchema = schemas.invoiceFields.omit({ webhookUrl: true }).extend({
  creatorAccount: z.string().refine((s) => StrKey.isValidContract(s), "must be a C... passkey account"),
}).superRefine(datesFit);

/**
 * Cheap pre-check before anything touches the chain: a cancel (or an
 * executed refund) without a well-formed cancel code is rejected with 403
 * `InvalidCancelCode`. The service then checks the HMAC itself.
 */
function requireCancelCodeShape(id: number, cancelCode: string | undefined): void {
  if (!cancelCode || !/^[0-9a-fA-F]{32}$/.test(cancelCode.trim())) {
    throw new HttpError(403, `cancel code missing or invalid for invoice ${id}`, "InvalidCancelCode");
  }
}

/** Stale-while-revalidate cache for the live `GET /api/state` snapshot (15 s TTL). */
export function createStateCache(service: Pick<ApiService, "state">): SwrCache<StateInfo> {
  return new SwrCache(() => service.state(), {
    onBackgroundError: (e) => console.warn(`[api] state cache refresh failed: ${errorMessage(e)}`),
  });
}

/** `"2403854309"` stroops to `"240.3854309"`. */
export function fromE7(value: string | number | bigint): string {
  let v: bigint;
  try {
    v = BigInt(value);
  } catch {
    return String(value);
  }
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const frac = (abs % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${abs / 10_000_000n}${frac ? `.${frac}` : ""}`;
}

const isFresh = (req: Request): boolean => req.query.fresh === "1" || req.query.fresh === "true";

/** Fixed-window per-IP limiter for write endpoints (protects sponsor funds). */
export function rateLimit(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.ip ?? "unknown";
    const now = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < now) {
      hits.set(key, { n: 1, reset: now + windowMs });
      next();
      return;
    }
    if (++h.n > max) {
      res.status(429).json({ error: "too many requests, try again shortly", code: "RateLimited" });
      return;
    }
    next();
  };
}

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap =
  (fn: Handler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res).then(
      (body) => {
        if (!res.headersSent) res.json(body);
      },
      (e: unknown) => next(e),
    );
  };

/** Webhook event for money locked from a deposit box, sent by the endpoint and by the background sweep. */
export const depositFundedEvent = (r: FundFromBoxResult): EmitInput => ({
  eventType: "invoice.funded",
  invoiceId: r.invoiceId,
  summary: `Invoice #${r.invoiceId} funded: a plain transfer of ${fromE7(r.fundedStroops)} to its deposit address is now locked in escrow`,
  data: { payer: r.payer, fundedAmount: fromE7(r.fundedStroops), lockedFxRate: fromE7(r.lockedRate), method: "deposit-box", depositBox: r.depositBox, transferTxHash: r.transfer?.txHash ?? null, txHash: r.txHash },
});

export interface AppOptions {
  /** Error reporting; the live server passes one when `SENTRY_DSN` is set. */
  reporter?: ErrorReporter;
  /** Prints one line per request (`logRequests`). */
  logRequests?: boolean;
  webDist?: string;
  /** Path of `recovery/paidmark-refund-exit.html`, served at `GET /recovery`. */
  recoveryHtml?: string;
  /** examples/locked-sale.html, served at /example/shop. */
  exampleHtml?: string;
  writeLimitPerMinute?: number;
  /** Optional Telegram bot (`POST /api/telegram/webhook`). */
  telegram?: TelegramOptions;
  telegramLimitPerMinute?: number;
  /** Shared `/api/state` cache (index.ts warms it at startup); one is created when omitted. */
  stateCache?: SwrCache<StateInfo>;
  /** Signed webhook hub; an ephemeral-key hub is created when omitted. */
  webhooks?: WebhookHub;
  /** Sends invoice events to the studio's server. Without it, `webhookUrl` is refused. */
  delivery?: DeliveryEngine;
  /** Paid and delivered invoices that wait for a visitor. */
  ready?: ReadyDesk;
  /** The demo studio behind `webhookUrl: "demo-studio"`. */
  demoStudio?: DemoStudio;
  /** Sealed deliveries of studios that bill through this server. */
  parcels?: ParcelDesk;
  /** Payments signed before the money is there; its routes exist only with it. */
  autopay?: Autopay;
  /** Reads which website vouches for a seller. */
  sellers?: SellerDomains;
  /** Recorded Testnet proof transactions, listed by the discovery endpoints. */
  proofs?: DiscoveryProof[];
  /** Recorded showcase invoices (#1003, the USDC showcase), listed by the discovery endpoints. */
  showcaseInvoices?: DiscoveryInvoice[];
}

const cspBase = (connect: string, images = ""): string =>
  `default-src 'self'; img-src 'self' data:${images}; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src ${connect}; base-uri 'self'`;
/** API, discovery and error responses: never framed. */
export const API_CSP = `${cspBase("'self'")}; frame-ancestors 'none'`;
/**
 * SPA pages: may be framed by Telegram Web so the Paidmark Mini App opens
 * inside web.telegram.org. Mobile and desktop Telegram clients load the page
 * in their own webview and are not affected by `frame-ancestors`. The ledger
 * check and the recovery page run in the visitor's browser, which asks
 * Stellar's public servers. `blob:` is what the page itself opened: the paid
 * picture, a sample, a sound.
 */
export const SPA_CSP = `${cspBase(`'self' ${STELLAR_TESTNET.rpcUrl} ${TESTNET_SECOND_RPC_URL} ${STELLAR_TESTNET.horizonUrl} ${STELLAR_TESTNET.friendbotUrl}`, " blob:")}; media-src blob:; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org`;
/** The income prover runs in a worker of its own. Only that file may compile WebAssembly; the pages may not. */
const PROVER_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'";

export function createApp(service: ApiService, opts: AppOptions = {}): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  if (opts.logRequests) app.use(logRequests());
  if (opts.reporter) app.use(reportFailedResponses(opts.reporter));
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", API_CSP);
    next();
  });
  app.use(express.json({ limit: "32kb" }));
  const writes = rateLimit(opts.writeLimitPerMinute ?? 40, 60_000);
  const stateCache = opts.stateCache ?? createStateCache(service);
  const webhooks = opts.webhooks ?? new WebhookHub();

  const emit = (input: EmitInput): void => {
    try {
      webhooks.emit(input);
    } catch (e) {
      console.warn(`[api] webhook emit failed: ${errorMessage(e)}`);
    }
  };
  const delivery = opts.delivery;
  const studio = opts.demoStudio;
  const parcels = opts.parcels;
  const autopay = opts.autopay;
  const sellers = opts.sellers;
  const wantDelivery = (url: string | undefined): void => {
    if (url && !delivery) throw new HttpError(409, "this server does not send webhooks", "WebhooksOff");
  };
  /** Subscribes the studio's server to a new invoice. The signing secret goes to the creator, once. */
  const subscribe = async (invoiceId: number, url: string | undefined, fromLedger: number, milestones: number) =>
    url && delivery ? delivery.subscribe({ invoiceId, url, fromLedger, milestones }) : null;

  /**
   * Runs a chain mutation, drops the cached state (even on failure, since a
   * failed call may still have landed a top-up or partial write), then emits
   * the signed webhooks for the successful result.
   */
  const mutate = async <T>(run: () => Promise<T>, after?: (result: T) => void | Promise<void>): Promise<T> => {
    let result: T;
    try {
      result = await run();
    } finally {
      stateCache.invalidate();
    }
    delivery?.nudge();
    if (after) {
      try {
        await after(result);
      } catch (e) {
        console.warn(`[api] webhook emit failed: ${errorMessage(e)}`);
      }
    }
    return result;
  };
  /** Emits `milestone.released`, then `invoice.completed` when the last milestone just went out. */
  const afterRelease = async (id: number, milestoneIndex: number, txHash: string): Promise<void> => {
    emit({ eventType: "milestone.released", invoiceId: id, summary: `Invoice #${id}: milestone ${milestoneIndex + 1} released and split`, data: { milestoneIndex, txHash } });
    const detail = await service.getInvoice(id).catch(() => null);
    const inv = detail?.invoice;
    if (inv?.status === "Completed") {
      emit({
        eventType: "invoice.completed",
        invoiceId: id,
        summary: `Invoice #${id} completed: all ${inv.milestones.length} milestones released`,
        data: { releasedAmount: fromE7(inv.released_amount), paySymbol: inv.pay_symbol, txHash },
      });
    }
  };

  const afterReturn = async (id: number, txHash: string): Promise<void> => {
    const inv = (await service.getInvoice(id).catch(() => null))?.invoice;
    emit({ eventType: "invoice.refunded", invoiceId: id, summary: `Invoice #${id}: the money for a locked file went back to the payer`, data: { refundedAmount: inv ? fromE7(inv.refunded_amount) : null, txHash } });
  };
  service.onSwept = (kind, id, idx, txHash) => {
    stateCache.invalidate();
    void (kind === "paid" ? afterRelease(id, idx, txHash) : afterReturn(id, txHash));
  };

  app.get("/api/health", (_req, res) => {
    res.json(service.health());
  });
  app.get(
    "/api/state",
    wrap(async (req, res) => {
      const r = await stateCache.get({ fresh: isFresh(req) });
      res.setHeader("X-Paidmark-Cache", r.status);
      res.setHeader("Cache-Control", "no-store");
      return r.value;
    }),
  );
  app.get(
    "/api/invoices",
    wrap(async (req, res) => {
      const r = await stateCache.get({ fresh: isFresh(req) });
      res.setHeader("X-Paidmark-Cache", r.status);
      res.setHeader("Cache-Control", "no-store");
      return { count: r.value.invoices.length, invoices: r.value.invoices, fetchedAt: r.value.fetchedAt };
    }),
  );
  app.get(
    "/api/books",
    wrap(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      const { after, limit } = schemas.booksPage.parse(req.query);
      return service.booksPage(after, limit);
    }),
  );
  app.get(
    "/api/quote",
    wrap(async (req) => {
      const q = schemas.quote.parse(req.query);
      return service.quote(q.currency, q.amount, q.pay);
    }),
  );
  app.get(
    "/api/invoices/:id",
    wrap(async (req) => service.getInvoice(schemas.invoiceId.parse(req.params.id))),
  );
  app.get(
    "/api/invoices/:id/receipt",
    wrap(async (req) => service.receipt(schemas.invoiceId.parse(req.params.id))),
  );
  app.get("/api/stats", wrap(() => service.stats()));
  app.post("/api/client-errors", rateLimit(30, 60_000), clientErrors(opts.reporter));
  app.post("/api/stats/check", writes, wrap(() => service.statsCheck()));
  app.post(
    "/api/passkey/deploy",
    writes,
    wrap(async (req) => {
      const input = schemas.deployPasskey.parse(req.body);
      return mutate(() => service.deployPasskey(input));
    }),
  );
  app.post(
    "/api/passkey/recover",
    writes,
    wrap(async (req) => {
      const input = schemas.recoverPasskey.parse(req.body);
      return mutate(() => service.recoverPasskey(input));
    }),
  );
  app.post(
    "/api/passkey/recover/finish",
    writes,
    wrap(async (req) => {
      const { accountId } = schemas.passkeyOnly.parse(req.body);
      return mutate(() => service.finishRecovery(accountId));
    }),
  );
  app.post(
    "/api/passkey/recover/cancel/prepare",
    writes,
    wrap(async (req) => service.prepareCancelRecovery(schemas.passkeyOnly.parse(req.body).accountId)),
  );
  app.post(
    "/api/passkey/recover/cancel/submit",
    writes,
    wrap(async (req) => {
      const b = schemas.submit.parse(req.body);
      return mutate(() => service.submitPrepared(b.requestId, b));
    }),
  );
  app.get(
    "/api/passkey/:accountId",
    wrap(async (req) => service.getPasskey(schemas.passkeyAccount.parse(req.params.accountId))),
  );
  app.post(
    "/api/passkey/verify",
    writes,
    wrap(async (req) => service.verifyPasskey(schemas.verifyPasskey.parse(req.body))),
  );
  // A shop's page creates the invoice of its buyer from the buyer's browser.
  app.options(["/api/invoices/create", "/api/price-tags/buy"], (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    res.setHeader("Access-Control-Max-Age", "86400");
    res.status(204).end();
  });
  app.post(
    "/api/invoices/create",
    writes,
    wrap(async (req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      const { webhookUrl: url, ...input } = createInvoiceSchema.parse(req.body);
      wantDelivery(url);
      return mutate(
        async () => {
          const r = await service.createInvoice(input);
          return { ...r, webhook: await subscribe(r.invoiceId, url, r.tx.ledger, input.milestones.length) };
        },
        (r) =>
          emit({
            eventType: "invoice.created",
            invoiceId: r.invoiceId,
            summary: `Invoice #${r.invoiceId} created: ${input.reference}, ${input.amount} ${input.currency} payable in ${input.pay}`,
            data: { reference: input.reference, currency: input.currency, amount: input.amount, pay: input.pay, milestones: input.milestones.length, muxedAddress: r.muxedAddress, txHash: r.txHash },
          }),
      );
    }),
  );
  // What a shop page sends for its buyer: the price as the seller signed it. The answer holds
  // nothing that belongs to the seller, neither the cancel code nor the webhook's secret.
  app.post(
    "/api/price-tags/buy",
    writes,
    wrap(async (req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      const tag = schemas.priceTag.parse(req.body);
      const problem = await priceTagProblem(tag, { networkPassphrase: TESTNET.networkPassphrase, escrow: service.escrowId() });
      if (problem) throw new HttpError(422, problem, "PriceTagRefused");
      wantDelivery(tag.notify ?? undefined);
      return mutate(
        async () => {
          const r = await service.createInvoice({
            reference: tag.name,
            currency: tag.currency,
            amount: tag.amount,
            pay: tag.pay,
            slippageBps: 150,
            expiryDays: 30,
            milestones: [{ label: tag.name, bps: 10_000 }],
            splits: [{ recipient: tag.payTo, bps: 10_000 }],
            documentHash: await priceTagHash(tag),
          });
          await subscribe(r.invoiceId, tag.notify ?? undefined, r.tx.ledger, 1);
          return { invoiceId: r.invoiceId, linkSecret: await tagLinkSecret(tag, r.invoiceId), txHash: r.txHash };
        },
        (r) =>
          emit({
            eventType: "invoice.created",
            invoiceId: r.invoiceId,
            summary: `Invoice #${r.invoiceId} created from a price tag: ${tag.name}, ${tag.amount} ${tag.currency}`,
            data: { reference: tag.name, currency: tag.currency, amount: tag.amount, pay: tag.pay, seller: tag.seller, txHash: r.txHash },
          }),
      );
    }),
  );
  app.get(
    "/api/demo/price-tag",
    wrap(async (_req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      return service.demoPriceTag();
    }),
  );
  // Passkey seller identity: the studio's own C... passkey account signs
  // create_invoice as `creator` and later cancel_invoice as `invoice.creator`.
  // Relayer-sourced and sponsor fee-bumped, so the seller pays 0 XLM.
  app.post(
    "/api/invoices/prepare-create",
    writes,
    wrap(async (req) => service.prepareCreate(prepareCreateSchema.parse(req.body))),
  );
  app.post(
    "/api/invoices/submit-create",
    writes,
    wrap(async (req) => {
      const { webhookUrl: url, ...b } = schemas.sellerSubmitCreate.parse(req.body);
      wantDelivery(url);
      return mutate(
        async () => {
          const r = await service.submitCreate(b.prepareId, b);
          const milestones = url ? (await service.getInvoice(r.invoiceId)).invoice.milestones.length : 0;
          return { ...r, webhook: await subscribe(r.invoiceId, url, r.tx.ledger, milestones) };
        },
        (r) =>
          emit({
            eventType: "invoice.created",
            invoiceId: r.invoiceId,
            summary: `Invoice #${r.invoiceId} created by the seller's passkey account ${r.creator}`,
            data: { creator: r.creator, method: "creator-passkey", muxedAddress: r.muxedAddress, txHash: r.txHash },
          }),
      );
    }),
  );
  app.post(
    "/api/invoices/:id/prepare-cancel",
    writes,
    wrap(async (req) => service.prepareCancel(schemas.invoiceId.parse(req.params.id))),
  );
  app.post(
    "/api/invoices/:id/prepare-requote",
    writes,
    wrap(async (req) => service.prepareRequote(schemas.invoiceId.parse(req.params.id))),
  );
  const emitRequoted = (r: RequoteResult) =>
    emit({
      eventType: "invoice.requoted",
      invoiceId: r.invoiceId,
      summary: `Invoice #${r.invoiceId} requoted at the live rate: ${fromE7(r.previousPayAmountStroops)} to ${fromE7(r.quotedPayAmountStroops)} ${r.paySymbol}`,
      data: { previousPayAmount: fromE7(r.previousPayAmountStroops), payAmount: fromE7(r.quotedPayAmountStroops), txHash: r.txHash, method: r.authorizedBy },
    });
  app.post(
    "/api/invoices/:id/submit-requote",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const b = schemas.sellerSubmit.parse(req.body);
      return mutate(() => service.submitRequote(id, b.prepareId, b), emitRequoted);
    }),
  );
  app.post(
    "/api/invoices/:id/requote",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const { cancelCode } = schemas.cancel.parse(req.body ?? {});
      requireCancelCodeShape(id, cancelCode);
      return mutate(() => service.requote(id, cancelCode), emitRequoted);
    }),
  );
  app.post(
    "/api/invoices/:id/submit-cancel",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const b = schemas.sellerSubmit.parse(req.body);
      return mutate(
        () => service.submitCancel(id, b.prepareId, b),
        (r) =>
          emit({
            eventType: "invoice.refunded",
            invoiceId: id,
            summary: `Invoice #${id} cancelled by its creator's passkey: ${fromE7(r.refundedStroops)} returned to the payer`,
            data: { refundedAmount: fromE7(r.refundedStroops), payer: r.payer, txHash: r.txHash, method: "cancel_invoice", authorizedBy: "creator-passkey" },
          }),
      );
    }),
  );
  app.post(
    "/api/invoices/:id/fund-demo",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const { pay } = schemas.payWith.parse(req.body ?? {});
      return mutate(
        () => service.fundDemo(id, pay),
        (r) =>
          emit({
            eventType: "invoice.funded",
            invoiceId: id,
            summary: `Invoice #${id} funded: ${fromE7(r.fundedStroops)} locked in escrow at FX rate ${fromE7(r.lockedRate)}`,
            data: { fundedAmount: fromE7(r.fundedStroops), lockedFxRate: fromE7(r.lockedRate), muxedAddress: r.muxedAddress, txHash: r.txHash, method: "demo-passkey" },
          }),
      );
    }),
  );
  app.post(
    "/api/invoices/:id/fund/prepare",
    writes,
    wrap(async (req) => {
      const { payer, pay } = schemas.fundPrepare.parse(req.body);
      return service.fundPrepare(schemas.invoiceId.parse(req.params.id), payer, pay);
    }),
  );
  app.post(
    "/api/invoices/:id/fund/warm",
    writes,
    wrap(async (req) => service.fundWarm(schemas.invoiceId.parse(req.params.id), schemas.payWith.parse(req.body ?? {}).pay)),
  );
  app.post(
    "/api/invoices/:id/fund/submit",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const b = schemas.submitAny.parse(req.body);
      return mutate(
        () => service.submitPrepared(b.requestId, b),
        (r) => emit({ eventType: "invoice.funded", invoiceId: id, summary: `Invoice #${id} funded by the payer's ${r.signedBy}`, data: { txHash: r.txHash, method: `payer-${r.signedBy}` } }),
      );
    }),
  );
  app.post(
    "/api/invoices/:id/release/prepare",
    writes,
    wrap(async (req) => {
      const { milestoneIndex, confirmHash } = schemas.releasePrepare.parse(req.body);
      return service.releasePrepare(schemas.invoiceId.parse(req.params.id), milestoneIndex, confirmHash);
    }),
  );
  app.post(
    "/api/invoices/:id/release/submit",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const b = schemas.submitAny.parse(req.body);
      return mutate(
        () => service.submitPrepared(b.requestId, b),
        (r) => {
          // No receipt: the money is set aside for a locked file and moves after the check.
          const idx = (r.result as { milestone_index?: unknown } | null)?.milestone_index;
          return typeof idx === "number" ? afterRelease(id, idx, r.txHash) : undefined;
        },
      );
    }),
  );
  app.post(
    "/api/invoices/:id/release",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const { milestoneIndex } = schemas.releaseDemo.parse(req.body ?? {});
      return mutate(
        () => service.releaseDemo(id, milestoneIndex),
        // With `awarded` the money is only set aside: nothing has moved yet.
        (r) => (r.receipt ? afterRelease(id, milestoneIndex, r.txHash) : r.awarded ? undefined : afterReturn(id, r.txHash)),
      );
    }),
  );
  // Contractor protection: the lead contractor marks a milestone delivered,
  // the payer may dispute inside the 7-day review window, and after it
  // anyone can claim the milestone for the contractor. A dispute is decided by
  // the arbiter the invoice names (`resolve`), by both sides naming the same
  // split (`offer`), by two sealed numbers that overlap (`seal`, `open-offers`), or
  // by the deadline (`settle-dispute`).
  const milestoneDetails = {
    deliver: (body: unknown) => schemas.deliver.parse(body),
    dispute: () => ({}),
    resolve: (body: unknown) => schemas.resolve.parse(body),
    offer: (body: unknown) => schemas.offer.parse(body),
    seal: (body: unknown) => schemas.seal.parse(body),
  };
  for (const action of ["deliver", "dispute", "resolve", "offer", "seal"] as const) {
    app.post(
      `/api/invoices/:id/milestones/:idx/${action}/prepare`,
      writes,
      wrap(async (req) =>
        service.milestonePrepare(
          schemas.invoiceId.parse(req.params.id),
          schemas.milestoneIndex.parse(req.params.idx),
          action,
          milestoneDetails[action](req.body ?? {}),
        ),
      ),
    );
  }
  app.post(
    "/api/invoices/:id/milestones/:idx/open-offers",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const idx = schemas.milestoneIndex.parse(req.params.idx);
      const { side, studioBps, salt } = schemas.openOffer.parse(req.body);
      return mutate(
        () => service.openOffer(id, idx, side, studioBps, salt),
        () => undefined,
      );
    }),
  );
  app.post(
    "/api/invoices/:id/settle-dispute",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      return mutate(
        () => service.settleLapsedDispute(id),
        (r) => (r.receipt ? afterRelease(id, r.receipt.milestone_index, r.txHash) : undefined),
      );
    }),
  );
  // A delivery travels in two steps: its hash goes on the ledger, then the sealed file comes here.
  const parcelDesk = () => {
    if (!parcels) throw new HttpError(409, "this server keeps no files", "ParcelsOff");
    return parcels;
  };
  const linkSecret = (req: Request) => schemas.linkSecret.parse(req.get("x-paidmark-link"));
  app.post(
    "/api/invoices/:id/milestones/:idx/parcel",
    rateLimit(10, 60_000),
    express.raw({ type: "application/octet-stream", limit: PARCEL_BODY_LIMIT }),
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const idx = schemas.milestoneIndex.parse(req.params.idx);
      if (!Buffer.isBuffer(req.body)) throw new HttpError(400, "send the delivery as application/octet-stream", "BadParcel");
      return parcelDesk().accept(id, idx, req.body);
    }),
  );
  app.get(
    "/api/invoices/:id/parcels",
    wrap(async (req, res) => {
      res.setHeader("Cache-Control", "private, no-store");
      return { parcels: (await parcels?.view(schemas.invoiceId.parse(req.params.id), linkSecret(req))) ?? [] };
    }),
  );
  app.post(
    "/api/invoices/:id/milestones/:idx/parcel/samples",
    rateLimit(30, 60_000),
    wrap(async (req, res) => {
      res.setHeader("Cache-Control", "private, no-store");
      return parcelDesk().openSample(schemas.invoiceId.parse(req.params.id), schemas.milestoneIndex.parse(req.params.idx), schemas.sample.parse(req.body ?? {}).sample, linkSecret(req));
    }),
  );
  // A studio that keeps the key on its own device answers here. What it sends proves itself against the ledger.
  app.post(
    "/api/invoices/:id/milestones/:idx/parcel/sample-keys",
    rateLimit(30, 60_000),
    wrap(async (req) => {
      const { sample, keys } = schemas.sampleKeys.parse(req.body);
      return parcelDesk().giveSample(schemas.invoiceId.parse(req.params.id), schemas.milestoneIndex.parse(req.params.idx), sample, keys);
    }),
  );
  app.post(
    "/api/invoices/:id/milestones/:idx/parcel/key",
    rateLimit(10, 60_000),
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const idx = schemas.milestoneIndex.parse(req.params.idx);
      await parcelDesk().giveKey(id, idx, schemas.fileKey.parse(req.body).keyHex);
      return mutate(async () => {
        await service.followAward(id, idx);
        return { taken: true };
      });
    }),
  );
  // The sealed file goes to the client before the payment, together with the hashes of its pieces.
  for (const part of ["sealed", "leaves"] as const) {
    app.get(`/api/invoices/:id/milestones/:idx/parcel/${part}`, async (req, res) => {
      const bytes = await parcelDesk()[part](schemas.invoiceId.parse(req.params.id), schemas.milestoneIndex.parse(req.params.idx), linkSecret(req));
      res.setHeader("Cache-Control", "private, no-store");
      res.type("application/octet-stream").send(Buffer.from(bytes));
    });
  }
  app.get(
    "/api/invoices/:id/milestones/:idx/parcel/key",
    wrap(async (req, res) => {
      res.setHeader("Cache-Control", "private, no-store");
      return parcelDesk().key(schemas.invoiceId.parse(req.params.id), schemas.milestoneIndex.parse(req.params.idx), linkSecret(req));
    }),
  );
  // After the approval of a locked file. Both calls carry their own proof, so nobody signs them.
  app.post(
    "/api/invoices/:id/milestones/:idx/settle",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const idx = schemas.milestoneIndex.parse(req.params.idx);
      const { secret } = schemas.settle.parse(req.body ?? {});
      return mutate(
        () => service.settleDelivery(id, idx, secret ?? null),
        (r) => (!r.alreadySettled && r.txHash ? afterRelease(id, idx, r.txHash) : undefined),
      );
    }),
  );
  app.post(
    "/api/invoices/:id/milestones/:idx/bad-piece",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const idx = schemas.milestoneIndex.parse(req.params.idx);
      const b = schemas.badPiece.parse(req.body);
      return mutate(
        () => service.proveBadPiece(id, idx, { piece: b.piece, sealed: new Uint8Array(Buffer.from(b.sealed, "base64")), plainHash: hexToBytes(b.plainHash), path: b.path.map(hexToBytes) }),
        (r) => afterReturn(id, r.txHash),
      );
    }),
  );
  app.post(
    "/api/invoices/:id/milestones/submit",
    writes,
    wrap(async (req) => {
      schemas.invoiceId.parse(req.params.id);
      const b = schemas.submitAny.parse(req.body);
      return mutate(() => service.submitPrepared(b.requestId, b));
    }),
  );
  app.post(
    "/api/invoices/:id/milestones/:idx/claim",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const idx = schemas.milestoneIndex.parse(req.params.idx);
      return mutate(
        () => service.claimMilestone(id, idx),
        (r) => (r.receipt ? afterRelease(id, idx, r.txHash) : undefined),
      );
    }),
  );
  app.post(
    "/api/invoices/:id/refund",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const { execute, cancelCode } = schemas.refund.parse(req.body ?? {});
      if (!execute) return service.refund(id, false);
      requireCancelCodeShape(id, cancelCode);
      return mutate(
        () => service.refund(id, true, cancelCode),
        (r) => {
          if (!r.executed) return;
          emit({
            eventType: "invoice.refunded",
            invoiceId: id,
            summary: `Invoice #${id} refunded: ${fromE7(r.executed.refundedStroops)} returned to the payer`,
            data: { refundedAmount: fromE7(r.executed.refundedStroops), txHash: r.executed.txHash },
          });
        },
      );
    }),
  );
  app.post(
    "/api/invoices/:id/cancel",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const { cancelCode } = schemas.cancel.parse(req.body ?? {});
      requireCancelCodeShape(id, cancelCode);
      return mutate(
        () => service.cancel(id, cancelCode),
        (r) =>
          emit({
            eventType: "invoice.refunded",
            invoiceId: id,
            summary: `Invoice #${id} cancelled by its creator: ${fromE7(r.refundedStroops)} returned to the payer`,
            data: { refundedAmount: fromE7(r.refundedStroops), payer: r.payer, txHash: r.txHash, method: "cancel_invoice" },
          }),
      );
    }),
  );
  // Deposit box: an address per invoice and payer that any wallet can pay with
  // a plain transfer. No signature and no trusted party on any of these.
  app.get(
    "/api/invoices/:id/deposit-box",
    wrap(async (req) => {
      const { payer, pay } = schemas.boxPayer.parse(req.query);
      return service.depositBox(schemas.invoiceId.parse(req.params.id), payer, pay);
    }),
  );
  app.post(
    "/api/invoices/:id/fund-from-box",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const input = schemas.fundFromBox.parse(req.body ?? {});
      return mutate(() => service.fundFromBox(id, input), (r) => emit(depositFundedEvent(r)));
    }),
  );
  // "Pay this invoice when my money arrives": signed once, before the money is there.
  if (autopay) {
    app.post(
      "/api/invoices/:id/autopay/prepare",
      writes,
      wrap(async (req) => {
        const { payer, pay } = schemas.autopayPayer.parse(req.body ?? {});
        return autopay.prepare(schemas.invoiceId.parse(req.params.id), payer, pay);
      }),
    );
    app.post(
      "/api/invoices/:id/autopay/submit",
      writes,
      wrap(async (req) => {
        const b = schemas.submit.parse(req.body);
        return mutate(() => autopay.submit(schemas.invoiceId.parse(req.params.id), b.requestId, b));
      }),
    );
    app.get(
      "/api/invoices/:id/autopay",
      wrap(async (req) => (await autopay.status(schemas.invoiceId.parse(req.params.id), schemas.autopayPayer.parse(req.query).payer)) ?? { status: "none" }),
    );
  }
  app.post(
    "/api/invoices/:id/refund-box",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const { payer } = schemas.boxPayer.parse(req.body ?? {});
      return mutate(
        () => service.refundBox(id, payer),
        (r) =>
          emit({
            eventType: "invoice.refunded",
            invoiceId: id,
            summary: `Invoice #${id}: ${fromE7(r.refundedStroops)} ${r.paySymbol} returned from its deposit address to the payer`,
            data: { refundedAmount: fromE7(r.refundedStroops), payer: r.payer, depositBox: r.depositBox, txHash: r.txHash, method: "refund_box" },
          }),
      );
    }),
  );
  app.post(
    "/api/invoices/:id/claim-held-share",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const { recipient } = schemas.heldShare.parse(req.body ?? {});
      return mutate(() => service.claimHeldShare(id, recipient));
    }),
  );
  app.post(
    "/api/invoices/:id/reconcile",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const input = schemas.reconcile.parse(req.body ?? {});
      return mutate(
        () => service.reconcile(id, input),
        (r) =>
          emit({
            eventType: "invoice.reconciled",
            invoiceId: id,
            summary: `Invoice #${id} reconciled: a plain transfer of ${fromE7(r.fundedStroops)} to its W... address is now locked in escrow`,
            data: { payer: r.payer, fundedAmount: fromE7(r.fundedStroops), fundingMethod: r.fundingMethod, muxedAddress: r.muxedAddress, transferTxHash: r.txRef, txHash: r.txHash },
          }),
      );
    }),
  );
  // The arbiter returns a verified, unallocated W...
  // deposit (unreconcilable after a large FX move or expiry, or the excess
  // of an overpayment) to its sender, never touching a funded invoice.
  app.post(
    "/api/invoices/:id/refund-unallocated",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const input = schemas.refundUnallocated.parse(req.body ?? {});
      return mutate(
        () => service.refundUnallocated(id, input),
        (r) =>
          emit({
            eventType: "invoice.refunded",
            invoiceId: id,
            summary: `Invoice #${id}: ${fromE7(r.refundedStroops)} ${r.paySymbol} of unallocated deposit returned to its sender`,
            data: { refundedAmount: fromE7(r.refundedStroops), payer: r.payer, txRef: r.txRef, refKind: r.refKind, txHash: r.txHash, method: "refund_unallocated_deposit" },
          }),
      );
    }),
  );
  app.post("/api/self-test", writes, wrap(() => service.selfTest()));

  const income = () => {
    if (!service.income) throw new HttpError(404, "this deployment has no income contract");
    return service.income;
  };
  app.get("/api/income", wrap(() => income().info()));
  app.get("/api/income/accounts/:account", wrap((req) => income().account(address.parse(req.params.account))));
  app.post(
    "/api/income/accounts/:account/prepare",
    writes,
    wrap((req) => {
      const { owner, invoices } = schemas.incomeCount.parse(req.body);
      return income().prepareCount(address.parse(req.params.account), owner, invoices);
    }),
  );
  app.post(
    "/api/income/submit",
    writes,
    wrap((req) => {
      const b = schemas.submitAny.parse(req.body);
      return service.submitPrepared(b.requestId, b);
    }),
  );
  app.get("/api/income/openings/:owner", wrap((req) => income().opening(fieldElement.parse(req.params.owner))));
  app.post("/api/income/statements", writes, wrap((req) => income().prove(schemas.incomeProof.parse(req.body))));
  app.post("/api/income/check", writes, wrap((req) => income().check(schemas.incomeProof.parse(req.body))));
  app.get("/api/income/statements/:id", wrap((req) => income().statement(schemas.statementId.parse(req.params.id))));

  // SDF Test Anchor rail: SEP-45 contract-account auth, SEP-24 USDC deposit and withdrawal.
  app.get("/api/anchor/info", wrap(() => service.anchorInfo()));
  app.post(
    "/api/anchor/sep45/challenge",
    writes,
    wrap(async (req) => service.anchorChallenge(schemas.anchorChallenge.parse(req.body ?? {}).account)),
  );
  app.post(
    "/api/anchor/sep45/token",
    writes,
    wrap(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      return service.anchorToken(schemas.anchorToken.parse(req.body ?? {}));
    }),
  );
  app.post(
    "/api/anchor/sep24/interactive",
    writes,
    wrap(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      return service.anchorInteractive(schemas.anchorInteractive.parse(req.body ?? {}));
    }),
  );
  // POST because the anchor token is a credential and must stay out of URLs; it changes nothing.
  app.post(
    "/api/anchor/sep24/transaction",
    rateLimit(opts.writeLimitPerMinute ?? 120, 60_000),
    wrap(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      const { token, id } = schemas.anchorTransaction.parse(req.body ?? {});
      return service.anchorTransaction(token, id);
    }),
  );
  app.post(
    "/api/anchor/cashout/prepare",
    writes,
    wrap(async (req) => service.anchorCashoutPrepare(schemas.anchorTransaction.merge(schemas.anchorChallenge).parse(req.body ?? {}))),
  );
  app.post(
    "/api/anchor/cashout/submit",
    writes,
    wrap(async (req) => {
      const b = schemas.submit.parse(req.body);
      return mutate(() => service.anchorCashoutSubmit(b.requestId, b));
    }),
  );

  // Circle CCTP V2 rail into a Stellar passkey account (domain 27).
  app.get("/api/cctp/config", wrap(() => service.cctpConfig()));
  app.get(
    "/api/cctp/attestation/:domain/:txHash",
    rateLimit(opts.writeLimitPerMinute ?? 120, 60_000),
    wrap(async (req) => service.cctpAttestation(schemas.cctpDomain.parse(req.params.domain), schemas.cctpTxHash.parse(req.params.txHash))),
  );
  app.post(
    "/api/cctp/receive",
    writes,
    wrap(async (req) => {
      const input = schemas.cctpReceive.parse(req.body ?? {});
      return mutate(() => service.cctpReceive(input));
    }),
  );
  app.post(
    "/api/cctp/return/prepare",
    writes,
    wrap(async (req) => service.cctpReturnPrepare(schemas.cctpReturnPrepare.parse(req.body ?? {}))),
  );
  app.post(
    "/api/cctp/return/submit",
    writes,
    wrap(async (req) => {
      const b = schemas.submit.parse(req.body);
      return mutate(() => service.cctpReturnSubmit(b.requestId, b));
    }),
  );

  // What the studio's server has been told about an invoice, and the demo studio's switch.
  const notifications = (id: number) => {
    const status = delivery?.status(id) ?? null;
    return {
      delivery: status,
      studio: status?.demo && studio ? studio.status(id) : null,
      // Opens the bot, which then writes when work arrives or money moves.
      follow: opts.telegram?.botToken && opts.telegram.follow ? `https://t.me/${TELEGRAM_BOT_HANDLE.slice(1)}?start=watch_${id}` : null,
    };
  };
  const demoInvoice = (id: number) => {
    if (!studio || !delivery?.status(id)?.demo) throw new HttpError(404, `invoice ${id} does not report to the demo studio`, "NoDemoStudio");
    return studio;
  };
  app.get("/api/invoices/:id/notifications", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(notifications(schemas.invoiceId.parse(req.params.id)));
  });
  app.post(
    "/api/invoices/:id/notifications/retry",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      await delivery?.retry(id);
      return notifications(id);
    }),
  );
  app.post(
    "/api/invoices/:id/studio",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const { online } = schemas.studioSwitch.parse(req.body ?? {});
      await demoInvoice(id).setOnline(id, online);
      if (online) await delivery!.retry(id);
      return notifications(id);
    }),
  );
  // Demo only: a paid and delivered invoice for the first page, and the change of its account's key to the visitor's.
  app.post(
    "/api/ready",
    // A waiting page asks 6 times a minute, and several visitors may share one address.
    rateLimit(60, 60_000),
    wrap(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      const { rpId, kind } = schemas.readyLend.parse(req.body);
      return { ready: (await opts.ready?.lend(rpId, kind)) ?? null };
    }),
  );
  app.post(
    "/api/ready/:id/take",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const { ticket, ...key } = schemas.readyTake.parse(req.body);
      if (!opts.ready) throw new HttpError(404, "this server prepares no invoices", "NoReadyDesk");
      return opts.ready.take(id, ticket, key);
    }),
  );
  // The studio delivers by itself when it hears of a payment; this asks again after a failed try.
  app.post(
    "/api/invoices/:id/studio/deliver",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      const desk = demoInvoice(id);
      return { delivered: await mutate(() => desk.deliver(id)) };
    }),
  );
  app.post(
    "/api/invoices/:id/studio/arbitrate",
    writes,
    wrap(async (req) => {
      const id = schemas.invoiceId.parse(req.params.id);
      demoInvoice(id);
      const { milestoneIndex, payStudio } = schemas.arbitrate.parse(req.body ?? {});
      return mutate(() => service.studioArbitrate(id, milestoneIndex, payStudio));
    }),
  );
  // The books, recomputed from the contract's own storage.
  const auditCache = new SwrCache(() => service.audit(), {
    ttlMs: 60_000,
    onBackgroundError: (e) => console.warn(`[api] audit refresh failed: ${errorMessage(e)}`),
  });
  app.get(
    "/api/audit",
    wrap(async (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      return (await auditCache.get()).value;
    }),
  );

  // Signed webhooks: recent events, HMAC verification and a synthetic test event.
  app.get("/api/webhooks/events", (_req, res) => {
    const events = webhooks.recent();
    res.setHeader("Cache-Control", "no-store");
    res.json({ ...webhooks.describe(), count: events.length, events });
  });
  app.post("/api/webhooks/verify", rateLimit(Math.max(opts.writeLimitPerMinute ?? 0, 120), 60_000), (req, res) => {
    const b = schemas.webhookVerify.parse(req.body ?? {});
    res.json({ valid: webhooks.verify(b.payloadJson, b.signatureHeader), algorithm: "HMAC-SHA256", header: WEBHOOK_SIGNATURE_HEADER, keyFingerprint: webhooks.fingerprint });
  });
  app.post("/api/webhooks/test", writes, (req, res) => {
    const { invoiceId } = schemas.webhookTest.parse(req.body ?? {});
    const event = webhooks.emit({
      eventType: "invoice.funded",
      invoiceId,
      test: true,
      summary: `Test event: invoice #${invoiceId} funded (synthetic, no transaction submitted)`,
      data: { txHash: null, method: "test" },
    });
    res.setHeader(WEBHOOK_SIGNATURE_HEADER, event.signatureHeader);
    res.setHeader(WEBHOOK_EVENT_HEADER, event.eventType);
    res.json({ event, header: WEBHOOK_SIGNATURE_HEADER, keyFingerprint: webhooks.fingerprint });
  });

  // Agent and integrator discovery, built from the live request origin.
  const discovery = (req: Request) => discoveryDocument(requestOrigin(req), service.health(), opts.proofs ?? [], webhooks, opts.showcaseInvoices ?? []);
  app.get("/llms.txt", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.type("text/plain; charset=utf-8").send(llmsTxt(discovery(req)));
  });
  // SEP-1: this site vouches for the account that issues the demo invoices.
  const relayer = () => service.health().channelPublicKey;
  app.get("/.well-known/stellar.toml", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.type("text/plain; charset=utf-8").send(sellerToml([relayer()], TESTNET.networkPassphrase));
  });
  app.get(
    "/api/seller-check",
    rateLimit(opts.writeLimitPerMinute ?? 60, 60_000),
    wrap(async (req): Promise<SellerCheck> => {
      const q = schemas.sellerCheck.parse(req.query);
      const own = normalizeDomain(new URL(requestOrigin(req)).hostname);
      const domain = q.domain ?? (q.account === relayer() ? own : null);
      if (domain && domain === own) return { account: q.account, domain, status: q.account === relayer() ? "verified" : "mismatch", reason: null };
      return sellers ? sellers.check(q.account, domain, q.fresh === "1") : { account: q.account, domain, status: domain ? "unreachable" : "none", reason: null };
    }),
  );
  app.get("/.well-known/paidmark.json", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.type("application/json").send(JSON.stringify(discovery(req), null, 2));
  });

  // Telegram updates all arrive from Telegram's own IPs, so the bot gets its
  // own, larger per-IP window instead of sharing the write limiter.
  // Mini App buttons point at `opts.telegram.publicOrigin`, or else at the
  // origin the webhook request arrived on (https behind Render's proxy).
  const telegram = new TelegramBot(service, opts.telegram ?? {});
  app.post(
    "/api/telegram/webhook",
    rateLimit(opts.telegramLimitPerMinute ?? 120, 60_000),
    wrap(async (req) => telegram.handleWebhook(req.get(TELEGRAM_SECRET_HEADER), req.body, requestOrigin(req))),
  );
  app.get("/api/telegram/status", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(telegram.status(requestOrigin(req)));
  });

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "not found" });
  });

  // Embeddable "Pay with Paidmark" button: a 0-dependency script that any
  // site can load; it only renders a link to /?invoice=<id>.
  const buttonJs = paidmarkButtonScript();
  app.get(EMBED_SCRIPT_PATH, (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.type("application/javascript; charset=utf-8").send(buttonJs);
  });

  // The state of one sale for that button on somebody else's website. Anyone
  // may ask; the blurred preview needs the secret of the client's link.
  const anyOrigin = (res: Response, methods: string, headers: string) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", methods);
    res.setHeader("Access-Control-Allow-Headers", headers);
    res.setHeader("Access-Control-Max-Age", "86400");
  };
  app.options(`${EMBED_LOCKED_PATH}/:id`, (_req, res) => {
    anyOrigin(res, "GET", "x-paidmark-link");
    res.status(204).end();
  });
  app.get(
    `${EMBED_LOCKED_PATH}/:id`,
    wrap(async (req, res): Promise<LockedSale> => {
      anyOrigin(res, "GET", "x-paidmark-link");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      res.setHeader("Cache-Control", "private, no-store");
      const id = schemas.invoiceId.parse(req.params.id);
      const [detail, views] = await Promise.all([service.getInvoice(id), parcels?.view(id, linkSecret(req)) ?? []]);
      return lockedSale(id, detail, views);
    }),
  );

  // A studio's own website, as one file. It creates an invoice per buyer.
  if (opts.exampleHtml && existsSync(opts.exampleHtml)) {
    const html = readFileSync(opts.exampleHtml, "utf8");
    const hashes = (tag: string) => [...html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => `'sha256-${createHash("sha256").update(m[1]!).digest("base64")}'`).join(" ");
    const csp = `default-src 'none'; img-src 'self' data:; connect-src 'self'; script-src 'self' ${hashes("script")}; style-src ${hashes("style")} 'unsafe-hashes'; style-src-attr 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
    app.get("/example/shop", (_req, res) => {
      res.setHeader("Content-Security-Policy", csp);
      res.setHeader("Cache-Control", "no-cache");
      res.type("html").send(html);
    });
  }

  // Offline refund exit page. It carries its own `default-src 'none'` CSP
  // (hashed inline script and style), sent here as the header as well.
  if (opts.recoveryHtml) {
    const file = opts.recoveryHtml;
    app.get(["/recovery", "/recovery/paidmark-refund-exit.html"], (req, res) => {
      if (!existsSync(file)) {
        res.status(404).type("text/plain").send("recovery page not built; run pnpm build");
        return;
      }
      const html = readFileSync(file, "utf8");
      res.setHeader("Content-Security-Policy", `${recoveryCspFromHtml(html) ?? "default-src 'none'"}; frame-ancestors 'none'`);
      res.setHeader("Cache-Control", "no-cache");
      if (req.query.download !== undefined || req.path.endsWith(".html")) res.attachment("paidmark-refund-exit.html");
      res.type("html").send(html);
    });
  }

  if (opts.webDist && existsSync(join(opts.webDist, "index.html"))) {
    const dist = opts.webDist;
    const firstPage = readFileSync(join(dist, "index.html"), "utf8");
    const sendPage = (req: Request, res: Response) => {
      res.setHeader("Cache-Control", "no-cache");
      res.type("html").send(pageFor(firstPage, requestOrigin(req), req.query));
    };
    // Only the SPA may be framed (by Telegram Web). `/api`, `/recovery` and
    // the discovery files are answered above and keep `X-Frame-Options: DENY`
    // and `frame-ancestors 'none'`.
    app.use((req, res, next) => {
      if (req.method === "GET" || req.method === "HEAD") {
        res.removeHeader("X-Frame-Options");
        res.setHeader("Content-Security-Policy", req.path.startsWith("/assets/prover.worker-") ? PROVER_CSP : SPA_CSP);
      }
      next();
    });
    app.get(["/", "/index.html"], sendPage);
    // The files of the prover: large, and their address changes with their content.
    app.get("/zk/:file", (req, res, next) => {
      const file = req.params.file;
      const packed = join(dist, "zk", `${file}.br`);
      if (!/^[a-z]+\.(wasm|zkey)$/.test(file) || !existsSync(packed)) return next();
      if (req.query.v) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      else res.setHeader("Cache-Control", "public, max-age=3600");
      res.setHeader("Vary", "Accept-Encoding");
      res.type(file.endsWith(".wasm") ? "application/wasm" : "application/octet-stream");
      if (!req.acceptsEncodings("br")) return res.sendFile(join(dist, "zk", file), { cacheControl: false });
      res.setHeader("Content-Encoding", "br");
      return res.sendFile(packed, { cacheControl: false });
    });
    // The name of a built file changes with its content, so a browser may keep it.
    app.use("/assets", express.static(join(dist, "assets"), { index: false, maxAge: "1y", immutable: true }));
    app.use(express.static(dist, { index: false, maxAge: "1h" }));
    // Without this npx would get a web page with a 200.
    app.get("/paidmark.tgz", (_req, res) => {
      res.status(404).json({ error: "the package is not built; run pnpm build" });
    });
    app.get(/^\/(?!api\/).*/, sendPage);
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) {
      res.status(400).json({
        error: "invalid request",
        code: "ValidationError",
        issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
      return;
    }
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, code: err.code ?? null });
      return;
    }
    if (err instanceof PaidmarkContractError) {
      res.status(422).json({ error: err.message, code: err.errorName, contractErrorCode: err.code });
      return;
    }
    if (err instanceof SyntaxError) {
      res.status(400).json({ error: "malformed JSON body", code: "ValidationError" });
      return;
    }
    // RPC and Horizon clients throw plain objects; never answer "[object Object]".
    const message = errorMessage(err);
    // Reported with its stack by reportFailedResponses, so a plain log line is enough here.
    res.locals.error = err;
    console.log(`[api] upstream error: ${message}`);
    res.status(502).json({ error: message, code: "UpstreamError" });
  });
  return app;
}
