import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { StrKey, WaybillContractError, errorMessage, recoveryCspFromHtml } from "@waybill/sdk";
import { z } from "zod";
import { TELEGRAM_SECRET_HEADER, TelegramBot, type TelegramOptions } from "./telegram.js";
import { HttpError, type ApiService } from "./types.js";

const hex = (bytes?: number) =>
  z
    .string()
    .regex(/^[0-9a-fA-F]+$/, "must be hex")
    .refine((s) => s.length % 2 === 0, "must have an even length")
    .refine((s) => bytes === undefined || s.length === bytes * 2, `must be ${bytes} bytes`);

const address = z
  .string()
  .refine((s) => StrKey.isValidEd25519PublicKey(s) || StrKey.isValidContract(s), "must be a G... or C... address");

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

export const schemas = {
  quote: z.object({
    currency: z.enum(["EUR", "USD"]),
    amount: decimal,
    pay: z.enum(["XLM", "USDC"]),
  }),
  invoiceId: z.coerce.number().int().min(1).max(2 ** 32),
  deployPasskey: z.object({
    credentialIdHex: hex().refine((s) => s.length >= 2 && s.length <= 2046, "must be 1 to 1023 bytes"),
    publicKeyHex65: hex(65).refine((s) => s.toLowerCase().startsWith("04"), "must be an uncompressed P-256 key (04...)"),
    fundTestXlm: z.boolean().default(true),
    rpId: rpId.optional(),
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
  createInvoice: z.object({
    reference: z.string().trim().min(1).max(64),
    currency: z.enum(["EUR", "USD"]),
    amount: decimal.refine((s) => Number(s) <= 1_000_000, "must be at most 1,000,000"),
    pay: z.enum(["XLM", "USDC"]),
    slippageBps: z.number().int().min(0).max(1000).default(150),
    expiryDays: z.number().int().min(1).max(90).default(30),
    milestones: z
      .array(z.object({ label: z.string().trim().min(1).max(64), bps: z.number().int().min(1).max(10_000) }))
      .min(1)
      .max(5),
    splits: z.array(z.object({ recipient: address, bps: z.number().int().min(1).max(10_000) })).min(1).max(5).optional(),
    payer: address.nullable().optional(),
  }),
  fundPrepare: z.object({ payer: z.string().refine((s) => StrKey.isValidContract(s), "must be a C... passkey account") }),
  releasePrepare: z.object({ milestoneIndex: z.number().int().min(0).max(4) }),
  releaseDemo: z.object({ milestoneIndex: z.number().int().min(0).max(4), mode: z.literal("demo").default("demo") }),
  submit: z.object({ requestId: z.string().uuid(), ...sigShape }),
  refund: z.object({ execute: z.boolean().default(false) }),
  reconcile: z.object({
    mode: z.enum(["simulate-external", "already-sent"]),
    payer: address.optional(),
  }),
};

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

export interface AppOptions {
  webDist?: string;
  /** Path of `recovery/waybill-refund-exit.html`, served at `GET /recovery`. */
  recoveryHtml?: string;
  writeLimitPerMinute?: number;
  /** Optional Telegram bot (`POST /api/telegram/webhook`). */
  telegram?: TelegramOptions;
  telegramLimitPerMinute?: number;
}

export function createApp(service: ApiService, opts: AppOptions = {}): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
    );
    next();
  });
  app.use(express.json({ limit: "32kb" }));
  const writes = rateLimit(opts.writeLimitPerMinute ?? 40, 60_000);

  app.get("/api/health", (_req, res) => {
    res.json(service.health());
  });
  app.get("/api/state", wrap(() => service.state()));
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
  app.post("/api/stats/check", writes, wrap(() => service.statsCheck()));
  app.post(
    "/api/passkey/deploy",
    writes,
    wrap(async (req) => service.deployPasskey(schemas.deployPasskey.parse(req.body))),
  );
  app.post(
    "/api/passkey/verify",
    writes,
    wrap(async (req) => service.verifyPasskey(schemas.verifyPasskey.parse(req.body))),
  );
  app.post(
    "/api/invoices/create",
    writes,
    wrap(async (req) => service.createInvoice(schemas.createInvoice.parse(req.body))),
  );
  app.post(
    "/api/invoices/:id/fund-demo",
    writes,
    wrap(async (req) => service.fundDemo(schemas.invoiceId.parse(req.params.id))),
  );
  app.post(
    "/api/invoices/:id/fund/prepare",
    writes,
    wrap(async (req) => service.fundPrepare(schemas.invoiceId.parse(req.params.id), schemas.fundPrepare.parse(req.body).payer)),
  );
  app.post(
    "/api/invoices/:id/fund/submit",
    writes,
    wrap(async (req) => {
      schemas.invoiceId.parse(req.params.id);
      const b = schemas.submit.parse(req.body);
      return service.submitPrepared(b.requestId, b);
    }),
  );
  app.post(
    "/api/invoices/:id/release/prepare",
    writes,
    wrap(async (req) =>
      service.releasePrepare(schemas.invoiceId.parse(req.params.id), schemas.releasePrepare.parse(req.body).milestoneIndex),
    ),
  );
  app.post(
    "/api/invoices/:id/release/submit",
    writes,
    wrap(async (req) => {
      schemas.invoiceId.parse(req.params.id);
      const b = schemas.submit.parse(req.body);
      return service.submitPrepared(b.requestId, b);
    }),
  );
  app.post(
    "/api/invoices/:id/release",
    writes,
    wrap(async (req) =>
      service.releaseDemo(schemas.invoiceId.parse(req.params.id), schemas.releaseDemo.parse(req.body ?? {}).milestoneIndex),
    ),
  );
  app.post(
    "/api/invoices/:id/refund",
    writes,
    wrap(async (req) => service.refund(schemas.invoiceId.parse(req.params.id), schemas.refund.parse(req.body ?? {}).execute)),
  );
  app.post(
    "/api/invoices/:id/reconcile",
    writes,
    wrap(async (req) => service.reconcile(schemas.invoiceId.parse(req.params.id), schemas.reconcile.parse(req.body ?? {}))),
  );
  app.post("/api/self-test", writes, wrap(() => service.selfTest()));

  // Telegram updates all arrive from Telegram's own IPs, so the bot gets its
  // own, larger per-IP window instead of sharing the write limiter.
  const telegram = new TelegramBot(service, opts.telegram ?? {});
  app.post(
    "/api/telegram/webhook",
    rateLimit(opts.telegramLimitPerMinute ?? 120, 60_000),
    wrap(async (req) => telegram.handleWebhook(req.get(TELEGRAM_SECRET_HEADER), req.body)),
  );

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "not found" });
  });

  // Offline refund exit page. It carries its own `default-src 'none'` CSP
  // (hashed inline script and style), sent here as the header as well.
  if (opts.recoveryHtml) {
    const file = opts.recoveryHtml;
    app.get(["/recovery", "/recovery/waybill-refund-exit.html"], (req, res) => {
      if (!existsSync(file)) {
        res.status(404).type("text/plain").send("recovery page not built; run pnpm build");
        return;
      }
      const html = readFileSync(file, "utf8");
      res.setHeader("Content-Security-Policy", `${recoveryCspFromHtml(html) ?? "default-src 'none'"}; frame-ancestors 'none'`);
      res.setHeader("Cache-Control", "no-cache");
      if (req.query.download !== undefined || req.path.endsWith(".html")) res.attachment("waybill-refund-exit.html");
      res.type("html").send(html);
    });
  }

  if (opts.webDist && existsSync(join(opts.webDist, "index.html"))) {
    const dist = opts.webDist;
    app.use(express.static(dist, { index: "index.html", maxAge: "1h" }));
    app.get(/^\/(?!api\/).*/, (_req, res) => {
      res.sendFile(join(dist, "index.html"));
    });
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
    if (err instanceof WaybillContractError) {
      res.status(422).json({ error: err.message, code: err.errorName, contractErrorCode: err.code });
      return;
    }
    if (err instanceof SyntaxError) {
      res.status(400).json({ error: "malformed JSON body", code: "ValidationError" });
      return;
    }
    // RPC and Horizon clients throw plain objects; never answer "[object Object]".
    const message = errorMessage(err);
    console.error(`[api] upstream error: ${message}`);
    res.status(502).json({ error: message, code: "UpstreamError" });
  });
  return app;
}
