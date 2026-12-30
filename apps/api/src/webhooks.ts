import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Signing of invoice webhooks, and a feed of the latest ones for the proofs
 * page. `delivery.ts` sends them to a studio's server. Every event body is
 * canonical JSON and is signed
 * with HMAC-SHA256 over its exact UTF-8 bytes. The signature travels in
 * `X-Paidmark-Signature-256: sha256=<hex>`, so a receiver verifies the raw body
 * it got before parsing it. The body carries its own `created` timestamp for
 * replay checks.
 *
 * The signing key comes from `PAIDMARK_WEBHOOK_SECRET` (at least 32 chars) or
 * is a random 32-byte key per process. Only a one-way fingerprint of the key
 * is ever published.
 */
export const WEBHOOK_SIGNATURE_HEADER = "X-Paidmark-Signature-256";
export const WEBHOOK_EVENT_HEADER = "X-Paidmark-Event";
export const WEBHOOK_ALGORITHM = "HMAC-SHA256";
export const WEBHOOK_MIN_SECRET_LENGTH = 32;
export const WEBHOOK_MAX_EVENTS = 50;

export const WEBHOOK_EVENT_TYPES = [
  "invoice.created",
  "invoice.requoted",
  "invoice.funded",
  "milestone.released",
  "invoice.completed",
  "invoice.refunded",
  "invoice.reconciled",
  "milestone.delivered",
  "milestone.disputed",
  "milestone.dispute_resolved",
  "milestone.split_offered",
  "milestone.offer_sealed",
  "milestone.offers_opened",
  "milestone.awarded",
  "milestone.opened",
  "milestone.bad_file",
  "milestone.never_opened",
  "invoice.overpayment_returned",
  "milestone.split",
  "invoice.caught_up",
] as const;

export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export interface WebhookEvent {
  id: string;
  eventType: WebhookEventType;
  /** ISO 8601 time the event was emitted. */
  timestamp: string;
  invoiceId: number;
  summary: string;
  /** The exact signed bytes. */
  payloadJson: string;
  /** `sha256=<64 hex>`, the value of `X-Paidmark-Signature-256`. */
  signatureHeader: string;
}

export interface EmitInput {
  eventType: WebhookEventType;
  invoiceId: number;
  summary: string;
  data?: Record<string, unknown>;
  test?: boolean;
}

export type WebhookKeySource = "env" | "ephemeral";

const SIGNATURE_RE = /^sha256=([0-9a-f]{64})$/;

export function signPayload(key: Buffer, payloadJson: string): string {
  return `sha256=${createHmac("sha256", key).update(payloadJson, "utf8").digest("hex")}`;
}

/** Constant-time check of a `sha256=<hex>` header against `payloadJson`. */
export function verifyPayload(key: Buffer, payloadJson: string, signatureHeader: string): boolean {
  const m = SIGNATURE_RE.exec(signatureHeader.trim().toLowerCase());
  if (!m) return false;
  const expected = createHmac("sha256", key).update(payloadJson, "utf8").digest();
  const given = Buffer.from(m[1]!, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** One-way, domain-separated fingerprint of the signing key (16 hex chars). */
export function keyFingerprint(key: Buffer): string {
  return createHash("sha256").update("paidmark-webhook-key-v1:").update(key).digest("hex").slice(0, 16);
}

export class WebhookHub {
  private readonly key: Buffer;
  readonly keySource: WebhookKeySource;
  readonly fingerprint: string;
  private readonly events: WebhookEvent[] = [];
  private readonly now: () => Date;

  constructor(opts: { secret?: string; now?: () => Date } = {}) {
    const secret = opts.secret;
    if (secret !== undefined && secret.length < WEBHOOK_MIN_SECRET_LENGTH) {
      throw new Error(`webhook secret must be at least ${WEBHOOK_MIN_SECRET_LENGTH} characters`);
    }
    this.key = secret ? Buffer.from(secret, "utf8") : randomBytes(32);
    this.keySource = secret ? "env" : "ephemeral";
    this.fingerprint = keyFingerprint(this.key);
    this.now = opts.now ?? (() => new Date());
  }

  emit(input: EmitInput): WebhookEvent {
    const created = this.now();
    const id = `evt_${randomBytes(12).toString("hex")}`;
    const body = {
      id,
      type: input.eventType,
      created: Math.floor(created.getTime() / 1000),
      livemode: false,
      network: "stellar-testnet",
      test: input.test === true,
      data: { invoiceId: input.invoiceId, summary: input.summary, ...(input.data ?? {}) },
    };
    const payloadJson = JSON.stringify(body);
    const event: WebhookEvent = {
      id,
      eventType: input.eventType,
      timestamp: created.toISOString(),
      invoiceId: input.invoiceId,
      summary: input.summary,
      payloadJson,
      signatureHeader: signPayload(this.key, payloadJson),
    };
    this.events.unshift(event);
    if (this.events.length > WEBHOOK_MAX_EVENTS) this.events.length = WEBHOOK_MAX_EVENTS;
    return event;
  }

  verify(payloadJson: string, signatureHeader: string): boolean {
    return verifyPayload(this.key, payloadJson, signatureHeader);
  }

  /** Newest first, at most `WEBHOOK_MAX_EVENTS`. */
  recent(): WebhookEvent[] {
    return [...this.events];
  }

  describe() {
    return {
      algorithm: WEBHOOK_ALGORITHM,
      header: WEBHOOK_SIGNATURE_HEADER,
      eventHeader: WEBHOOK_EVENT_HEADER,
      signatureFormat: "sha256=<hex HMAC-SHA256 of the raw UTF-8 payloadJson>",
      keySource: this.keySource,
      keyFingerprint: this.fingerprint,
      eventTypes: [...WEBHOOK_EVENT_TYPES],
      maxEvents: WEBHOOK_MAX_EVENTS,
    };
  }
}

/** Builds the hub from `PAIDMARK_WEBHOOK_SECRET`; a short secret falls back to an ephemeral key with a warning. */
export function webhookHubFromEnv(env: NodeJS.ProcessEnv): { hub: WebhookHub; warnings: string[] } {
  const secret = env.PAIDMARK_WEBHOOK_SECRET?.trim() || undefined;
  if (secret && secret.length < WEBHOOK_MIN_SECRET_LENGTH) {
    return {
      hub: new WebhookHub(),
      warnings: [`PAIDMARK_WEBHOOK_SECRET is shorter than ${WEBHOOK_MIN_SECRET_LENGTH} characters; using an ephemeral per-process key instead`],
    };
  }
  return { hub: new WebhookHub({ secret }), warnings: [] };
}
