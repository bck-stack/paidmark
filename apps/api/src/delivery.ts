import { createHash, createHmac, randomBytes } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { dirname, join } from "node:path";
import { WEBHOOK_EVENT_HEADER, WEBHOOK_SIGNATURE_HEADER, signPayload, type WebhookEventType } from "./webhooks.js";

/**
 * Delivery of invoice events to the server of the studio that issued the
 * invoice.
 *
 * The queue is the ledger. Every event is read from the escrow contract's own
 * events and gets an id derived from its place on the ledger, so a restart of
 * this process, or of the studio's server, loses nothing: what was not
 * acknowledged is read again and sent again under the same id. Delivery is
 * therefore at least once, and a receiver drops a repeat by its id. Events of
 * one invoice arrive in order; an unreachable server holds back only its own.
 *
 * An RPC keeps events for about 7 days. After a longer pause the engine reads
 * the invoice itself, which never leaves the ledger, and sends its state as
 * `invoice.caught_up` in place of the steps that nobody can list any more.
 */
export const DELIVERY_ATTEMPT_HEADER = "X-Paidmark-Attempt";
export const DEMO_STUDIO = "demo-studio";
/** Waits between tries, in ms; the last one repeats until `DAILY_AFTER_MS`. */
export const RETRY_MS = [5_000, 15_000, 45_000, 120_000, 300_000, 900_000, 3_600_000] as const;
export const DEMO_RETRY_MS = [3_000, 5_000, 8_000, 10_000] as const;
export const GIVE_UP_AFTER_MS = 30 * 24 * 3_600_000;
/** After three days without an answer an endpoint is asked once a day. */
export const DAILY_AFTER_MS = 72 * 3_600_000;
const DAY_MS = 24 * 3_600_000;
/** Demo invoices are left behind by visitors, so they are watched for a week. A studio's own invoice is watched until it is closed. */
export const DEMO_WATCH_MS = 7 * 24 * 3_600_000;
const SEND_TIMEOUT_MS = 8_000;
/** RPC nodes behind one address are a few ledgers apart, so every scan starts a little before the last one ended. */
const SCAN_OVERLAP_LEDGERS = 6;
/** Where the last scan ended, kept over a restart. It is written once in about an hour. */
const SCAN_KEY = "scan:to";
const SCAN_NOTE_LEDGERS = 720;

/** One event of the escrow contract as the RPC returned it, decoded. */
export interface LedgerEvent {
  /** RPC event id: ledger, transaction and event order. Unique and stable. */
  id: string;
  ledger: number;
  closedAt: string;
  /** Null only for the state after a gap, which stands for no single transaction. */
  txHash: string | null;
  /** Contract event name, for example `milestone_released`. */
  name: string;
  invoiceId: number;
  data: Record<string, unknown>;
}

export interface DeliveryStore {
  list(prefix: string): Promise<{ key: string; value: unknown }[]>;
  /** `null` deletes the entry. */
  put(key: string, value: unknown): Promise<void>;
  /** Bytes that are read back one at a time, apart from the records `list` returns. None at all deletes the entry. */
  putBytes(key: string, bytes: Uint8Array): Promise<void>;
  getBytes(key: string): Promise<Uint8Array | null>;
}

/** Keeps everything in this process; used by tests and when no store is configured. */
export class MemoryStore implements DeliveryStore {
  protected readonly map = new Map<string, unknown>();
  private readonly bytes = new Map<string, Uint8Array>();
  async list(prefix: string) {
    return [...this.map].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) }));
  }
  async put(key: string, value: unknown) {
    if (value === null) this.map.delete(key);
    else this.map.set(key, structuredClone(value));
  }
  async putBytes(key: string, bytes: Uint8Array) {
    if (bytes.length === 0) this.bytes.delete(key);
    else this.bytes.set(key, bytes.slice());
  }
  async getBytes(key: string) {
    return this.bytes.get(key) ?? null;
  }
}

/** One JSON file, replaced as a whole on every write, so a crash leaves the old or the new one. Bytes go to files next to it. */
export class FileStore extends MemoryStore {
  constructor(private readonly path: string) {
    super();
    try {
      for (const [k, v] of Object.entries(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)) this.map.set(k, v);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  override async put(key: string, value: unknown) {
    await super.put(key, value);
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(`${this.path}.tmp`, JSON.stringify(Object.fromEntries(this.map)));
    renameSync(`${this.path}.tmp`, this.path);
  }
  private fileFor(key: string): string {
    return join(`${this.path}.bytes`, createHash("sha256").update(key).digest("hex"));
  }
  override async putBytes(key: string, bytes: Uint8Array) {
    const file = this.fileFor(key);
    if (bytes.length === 0) return rmSync(file, { force: true });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, bytes);
    renameSync(`${file}.tmp`, file);
  }
  override async getBytes(key: string) {
    try {
      return new Uint8Array(readFileSync(this.fileFor(key)));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }
}

/** The part of a store that belongs to one escrow contract; invoice numbers start again with the next one. */
export function scopedStore(store: DeliveryStore, scope: string): DeliveryStore {
  const at = `${scope}/`;
  return {
    list: async (prefix) => (await store.list(at + prefix)).map((e) => ({ ...e, key: e.key.slice(at.length) })),
    put: (key, value) => store.put(at + key, value),
    putBytes: (key, bytes) => store.putBytes(at + key, bytes),
    getBytes: (key) => store.getBytes(at + key),
  };
}

/** An answer that would be the same the second time. */
class StoreRefused extends Error {}

/** Remote key-value store for a host without a disk: `GET ?prefix=` lists, `PUT ?key=` writes, `?bytes=` does both for base64 text. */
export class HttpStore implements DeliveryStore {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  private async call(query: string, init: RequestInit = {}): Promise<Response> {
    try {
      return await this.once(query, init);
    } catch (e) {
      if (e instanceof StoreRefused) throw e;
      // Every call writes a whole value or only reads, so the same call may go out twice.
      console.warn(`[delivery] the store did not answer, asking again: ${e instanceof Error ? e.message : String(e)}`);
      return this.once(query, init);
    }
  }
  private async once(query: string, init: RequestInit): Promise<Response> {
    const res = await this.fetchImpl(`${this.url}?${query}`, {
      ...init,
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return res;
    const message = `delivery store answered HTTP ${res.status}`;
    throw res.status < 500 ? new StoreRefused(message) : new Error(message);
  }
  async list(prefix: string) {
    return (await (await this.call(`prefix=${encodeURIComponent(prefix)}`)).json()) as { key: string; value: unknown }[];
  }
  async put(key: string, value: unknown) {
    await this.call(`key=${encodeURIComponent(key)}`, { method: "PUT", body: JSON.stringify(value) });
  }
  async putBytes(key: string, bytes: Uint8Array) {
    await this.call(`bytes=${encodeURIComponent(key)}`, { method: "PUT", body: Buffer.from(bytes).toString("base64") });
  }
  async getBytes(key: string) {
    const text = await (await this.call(`bytes=${encodeURIComponent(key)}`)).text();
    return text ? new Uint8Array(Buffer.from(text, "base64")) : null;
  }
}

const RESERVED = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) RESERVED.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) RESERVED.addSubnet(net, bits, "ipv6");
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");

/** True for an address on the public internet; private, local and reserved ranges are not. */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !RESERVED.check(ip, "ipv4");
  if (family === 6) return GLOBAL_V6.check(ip, "ipv6") && !RESERVED.check(ip, "ipv6");
  return false;
}

/** Reason why `raw` cannot receive webhooks, or null. The address behind the name is checked on every connection. */
export function endpointProblem(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "must be a full address such as https://studio.example/webhooks";
  }
  if (u.protocol !== "https:") return "must start with https://";
  if (u.username || u.password) return "must not contain a user name or password";
  if (u.port) return "must use the standard https port";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) || !host.includes(".") || /(^|\.)(localhost|local|internal|test|invalid)$/i.test(host)) return "must be a public host name";
  return null;
}

export interface SendResult {
  /** HTTP status, or null when no answer came. */
  status: number | null;
  error: string | null;
}
export type Send = (url: string, headers: Record<string, string>, body: string) => Promise<SendResult>;

type Lookup = (host: string, opts: { all: true }, cb: (err: Error | null, addrs: LookupAddress[]) => void) => void;

/** Name lookup of one connection that refuses private, local and reserved addresses. */
const publicLookup =
  (resolve: Lookup): LookupFunction =>
  (host, opts, cb) =>
    resolve(host, { all: true }, (err, addrs) => {
      if (err) return cb(err, []);
      if (addrs.length === 0 || !addrs.every((a) => isPublicAddress(a.address))) return cb(new Error("the host is not a public address"), []);
      if (opts.all) cb(null, addrs);
      else cb(null, addrs[0]!.address, addrs[0]!.family);
    });

const TEXT_MAX_BYTES = 100_000;
const TEXT_TIMEOUT_MS = 6_000;

/** The site exists and has no such file, or does not exist at all: trying again changes nothing. */
export class NoSuchFile extends Error {}

/** GETs a small public https text file without following redirects; throws a readable reason otherwise. */
export function readPublicText(url: string, resolve: Lookup = dnsLookup as Lookup): Promise<string> {
  return new Promise((done, fail) => {
    const req = httpsRequest(url, { headers: { accept: "text/plain, */*" }, timeout: TEXT_TIMEOUT_MS, lookup: publicLookup(resolve) }, (res) => {
      if (res.statusCode !== 200) {
        res.destroy();
        const code = res.statusCode ?? 0;
        return fail(new (code >= 500 || code === 429 ? Error : NoSuchFile)(`the site answered HTTP ${code}`));
      }
      const parts: Buffer[] = [];
      let size = 0;
      res.on("data", (b: Buffer) => {
        size += b.length;
        if (size > TEXT_MAX_BYTES) return req.destroy(new Error("the file is larger than 100 KB"));
        parts.push(b);
      });
      res.on("end", () => done(Buffer.concat(parts).toString("utf8")));
      res.on("error", fail);
    });
    const giveUp = setTimeout(() => req.destroy(new Error("the site did not answer in time")), TEXT_TIMEOUT_MS);
    req.on("close", () => clearTimeout(giveUp));
    req.on("error", (e: NodeJS.ErrnoException) => fail(e.code === "ENOTFOUND" ? new NoSuchFile("the site does not exist") : new Error(e.message || e.code || "connection failed")));
    req.end();
  });
}

/**
 * POSTs `body` without following redirects. `https` goes to public addresses
 * only: the check sits in the connection's own name lookup, so a name that
 * changes its address between a check and the connection gains nothing.
 */
export function makeSender(resolve: Lookup = dnsLookup as Lookup): Send {
  return (url, headers, body) =>
    new Promise((done) => {
      const u = new URL(url);
      const local = u.protocol === "http:";
      const req = (local ? httpRequest : httpsRequest)(
        u,
        {
          method: "POST",
          headers: { ...headers, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
          timeout: SEND_TIMEOUT_MS,
          ...(local
            ? {}
            : { lookup: publicLookup(resolve) }),
        },
        (res) => {
          res.destroy();
          done({ status: res.statusCode ?? null, error: null });
        },
      );
      const giveUp = setTimeout(() => req.destroy(new Error(`no answer in ${SEND_TIMEOUT_MS / 1000} seconds`)), SEND_TIMEOUT_MS);
      req.on("close", () => clearTimeout(giveUp));
      req.on("timeout", () => req.destroy(new Error(`no answer in ${SEND_TIMEOUT_MS / 1000} seconds`)));
      req.on("error", (e: NodeJS.ErrnoException) => done({ status: null, error: e.message || e.code || "connection failed" }));
      req.end(body);
    });
}

export interface Delivery {
  id: string;
  type: WebhookEventType;
  ledger: number;
  txHash: string | null;
  payloadJson: string;
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  firstTriedAt: number | null;
  nextAttemptAt: number | null;
  deliveredAt: number | null;
  /** True after `GIVE_UP_AFTER_MS`; `retry` starts it again. */
  stopped: boolean;
}

export interface Subscription {
  invoiceId: number;
  /** Empty when only chats follow the invoice and no server does. */
  url: string;
  /** Telegram chats that asked to be told, and since when (ms). */
  chats?: { id: number; since: number }[];
  fromLedger: number;
  /** Steps of this invoice were missed for good, so its state says when it is finished, not a count. */
  caughtUp?: true;
  createdAt: number;
  milestones: number;
  releasedCount: number;
  closed: boolean;
  events: Delivery[];
}

const EVENT_TYPE: Record<string, WebhookEventType> = {
  invoice_created: "invoice.created",
  invoice_requoted: "invoice.requoted",
  invoice_funded: "invoice.funded",
  deposit_box_funded: "invoice.funded",
  direct_deposit_reconciled: "invoice.reconciled",
  milestone_delivered: "milestone.delivered",
  milestone_dispute_opened: "milestone.disputed",
  milestone_dispute_resolved: "milestone.dispute_resolved",
  split_offered: "milestone.split_offered",
  offer_sealed: "milestone.offer_sealed",
  offers_opened: "milestone.offers_opened",
  milestone_awarded: "milestone.awarded",
  delivery_opened: "milestone.opened",
  bad_piece_proven: "milestone.bad_file",
  unopened_reclaimed: "milestone.never_opened",
  overpayment_returned: "invoice.overpayment_returned",
  milestone_split: "milestone.split",
  milestone_released: "milestone.released",
  invoice_refunded: "invoice.refunded",
};

const SUMMARY: Record<string, string> = {
  "invoice.created": "created",
  "invoice.requoted": "requoted at the live rate",
  "invoice.funded": "paid into escrow",
  "invoice.reconciled": "paid by a plain transfer, now in escrow",
  "milestone.delivered": "work delivered, review started",
  "milestone.disputed": "milestone disputed by the client",
  "milestone.dispute_resolved": "dispute resolved",
  "milestone.split_offered": "one side offered to split a milestone",
  "milestone.offer_sealed": "one side sealed an offer to split a milestone",
  "milestone.offers_opened": "both sealed offers opened together",
  "milestone.awarded": "money set aside for a locked file, its key is due",
  "milestone.opened": "the locked file is open, its pieces are being checked",
  "milestone.bad_file": "the opened file was not what was promised, the money went back",
  "milestone.never_opened": "the key of the file never came, the money went back",
  "invoice.overpayment_returned": "paid more than asked, the difference went back",
  "milestone.split": "milestone split between both sides",
  "milestone.released": "milestone approved and paid out",
  "invoice.completed": "completed, every milestone settled",
  "invoice.refunded": "refunded to the client",
  "invoice.caught_up": "as it stands now, after steps that could not be read any more",
};

/** JSON form of a decoded contract value: big integers become strings, bytes become hex. */
function plain(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Uint8Array) return Buffer.from(v).toString("hex");
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}

/** What `invoice.caught_up` tells: enough to do everything the missed events would have asked for. */
export interface InvoiceState {
  status: string;
  milestones: { milestone_index: number; delivered: boolean; disputed: boolean; approved: boolean; released: boolean; /** What the contractors got, in the token's smallest unit; null before the release. */ payout_amount: string | null }[];
}

export interface DeliveryEngineOptions {
  store: DeliveryStore;
  /** Signing key of the API; every endpoint gets a secret of its own derived from it. */
  key: Buffer;
  /** `from` is the ledger the scan really began at; later than asked when the RPC no longer has the rest. */
  readEvents: (startLedger: number) => Promise<{ events: LedgerEvent[]; from?: number; scannedTo: number }>;
  /** An invoice as the ledger has it now. */
  readState?: (invoiceId: number) => Promise<InvoiceState>;
  send?: Send;
  /** Address of the built-in demo studio's receiver for an invoice. */
  demoUrl?: (invoiceId: number) => string;
  /** Tells one chat about a step of an invoice it follows. */
  notifyChat?: (chatId: number, news: { invoiceId: number; type: WebhookEventType; txHash: string | null }) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
}

/** After one of these nothing more happens to an invoice. */
const ENDS: ReadonlySet<string> = new Set(["invoice.completed", "invoice.refunded"]);

/** Steps a client wants to hear about: work to review, and where the money went. */
export const CHAT_NEWS: ReadonlySet<WebhookEventType> = new Set([
  "milestone.delivered",
  "milestone.dispute_resolved",
  "milestone.split_offered",
  "milestone.split",
  "milestone.awarded",
  "milestone.opened",
  "milestone.bad_file",
  "milestone.never_opened",
  "milestone.released",
  "invoice.refunded",
  "invoice.caught_up",
]);
/** Chats per invoice: the client, the studio, and a few people around them. */
const MAX_CHATS = 5;

export class DeliveryEngine {
  private readonly subs = new Map<number, Subscription>();
  private readonly send: Send;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private scannedTo = 0;
  /** Everything up to this ledger was read, also by an earlier run; 0 when nobody knows. */
  private seenTo = 0;
  private notedTo = 0;
  private failedScans = 0;
  private scanning: Promise<void> | null = null;
  private readonly sending = new Set<number>();
  private readonly writes = new Map<number, Promise<void>>();
  private again = false;
  private timers = new Set<NodeJS.Timeout>();

  constructor(private readonly o: DeliveryEngineOptions) {
    this.send = o.send ?? makeSender();
    this.now = o.now ?? Date.now;
    this.log = o.log ?? ((l) => console.log(`[delivery] ${l}`));
  }

  /** Loads the subscriptions of earlier runs. The next `tick` reads the ledger again from the oldest open invoice. */
  async load(): Promise<number> {
    for (const { value } of await this.o.store.list("sub:")) {
      const s = value as Subscription;
      if (!this.subs.has(s.invoiceId)) this.subs.set(s.invoiceId, s);
    }
    this.scannedTo = 0;
    const [mark] = await this.o.store.list(SCAN_KEY);
    this.seenTo = this.notedTo = Number((mark?.value as { ledger?: number } | undefined)?.ledger ?? 0);
    return this.subs.size;
  }

  secretFor(invoiceId: number, url: string): string {
    return `whsec_${createHmac("sha256", this.o.key).update(`endpoint-v1:${invoiceId}:${url}`).digest("hex")}`;
  }

  async subscribe(input: { invoiceId: number; url: string; fromLedger: number; milestones: number }): Promise<{ endpoint: string; signingSecret: string }> {
    if (input.url !== DEMO_STUDIO) {
      const problem = endpointProblem(input.url);
      if (problem) throw new Error(`webhook address ${problem}`);
    }
    const s: Subscription = { ...input, createdAt: this.now(), releasedCount: 0, closed: false, events: [], chats: this.subs.get(input.invoiceId)?.chats };
    this.subs.set(s.invoiceId, s);
    // The creation event is a ledger or two behind the last scan.
    this.scannedTo = Math.min(this.scannedTo || input.fromLedger, input.fromLedger);
    await this.save(s);
    this.nudge();
    return { endpoint: this.describeEndpoint(s), signingSecret: this.secretFor(s.invoiceId, s.url) };
  }

  /** Sends the news of an invoice to a chat from now on. False when the invoice has too many followers. */
  async follow(input: { invoiceId: number; chatId: number; fromLedger: number; milestones: number }): Promise<boolean> {
    let s = this.subs.get(input.invoiceId);
    if (!s) {
      s = { invoiceId: input.invoiceId, url: "", fromLedger: input.fromLedger, createdAt: this.now(), milestones: input.milestones, releasedCount: 0, closed: false, events: [] };
      this.subs.set(s.invoiceId, s);
      this.scannedTo = Math.min(this.scannedTo || input.fromLedger, input.fromLedger);
    }
    s.chats ??= [];
    if (!s.chats.some((c) => c.id === input.chatId)) {
      if (s.chats.length >= MAX_CHATS) return false;
      s.chats.push({ id: input.chatId, since: this.now() });
      await this.save(s);
    }
    this.nudge();
    return true;
  }

  /** Forgets a chat, for one invoice or for all. Returns how many invoices it followed. */
  async unfollow(chatId: number, invoiceId?: number): Promise<number> {
    const followed = [...this.subs.values()].filter((s) => (invoiceId === undefined || s.invoiceId === invoiceId) && s.chats?.some((c) => c.id === chatId));
    for (const s of followed) {
      s.chats = s.chats!.filter((c) => c.id !== chatId);
      await this.save(s);
    }
    return followed.length;
  }

  private async tellChats(s: Subscription, e: LedgerEvent, type: WebhookEventType): Promise<void> {
    if (!this.o.notifyChat || !CHAT_NEWS.has(type)) return;
    for (const c of s.chats ?? []) {
      if (Date.parse(e.closedAt) < c.since) continue;
      await this.o.notifyChat(c.id, { invoiceId: s.invoiceId, type, txHash: e.txHash }).catch((err: unknown) => {
        console.warn(`[delivery] a chat was not told about invoice #${s.invoiceId}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  /** Scans soon, and twice more: the RPC shows a transaction's events a moment after it is confirmed. */
  nudge(): void {
    for (const ms of [0, 1_500, 4_000]) this.at(ms);
  }

  private at(ms: number): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      void this.tick();
    }, ms);
    t.unref?.();
    this.timers.add(t);
  }

  close(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /** One round: read new ledger events, then send what is due. A slow server holds up nobody else's events. */
  async tick(): Promise<void> {
    await this.scanOnce();
    await Promise.all([...this.subs.values()].map((s) => this.deliver(s)));
  }

  /** Calls that arrive during a scan share one more scan after it. */
  private scanOnce(): Promise<void> {
    if (this.scanning) {
      this.again = true;
      return this.scanning;
    }
    this.scanning = (async () => {
      do {
        this.again = false;
        try {
          await this.scan();
          this.failedScans = 0;
        } catch (e) {
          // Nothing is lost: the next round starts at the same ledger. Three in a row is an outage.
          const line = `the ledger could not be read (${++this.failedScans} in a row): ${e instanceof Error ? e.message : String(e)}`;
          if (this.failedScans >= 3) console.warn(`[delivery] ${line}`);
          else this.log(line);
        }
      } while (this.again);
      this.scanning = null;
    })();
    return this.scanning;
  }

  private watched(s: Subscription): boolean {
    return !s.closed && (s.url !== DEMO_STUDIO || this.now() - s.createdAt < DEMO_WATCH_MS);
  }

  private async scan(): Promise<void> {
    const open = [...this.subs.values()].filter((s) => this.watched(s));
    if (open.length === 0) return;
    const oldest = Math.min(...open.map((s) => s.fromLedger));
    const start = this.scannedTo ? Math.max(oldest, this.scannedTo - SCAN_OVERLAP_LEDGERS) : oldest;
    const { events, from = start, scannedTo } = await this.o.readEvents(start);
    const changed = new Set<Subscription>();
    // The ledgers after `seenTo` and before `from` were read by nobody, and the RPC has dropped them.
    const missed = this.seenTo > 0 && from > this.seenTo + 1 ? open.filter((s) => s.fromLedger < from) : [];
    const states = new Map<number, InvoiceState>();
    for (const s of missed) if (this.o.readState) states.set(s.invoiceId, await this.o.readState(s.invoiceId));
    const news: [Subscription, LedgerEvent, WebhookEventType][] = [];
    for (const s of missed) {
      const state = states.get(s.invoiceId);
      if (!state) continue;
      const e: LedgerEvent = { id: `${s.invoiceId}:missed:${from}`, ledger: from, closedAt: new Date(this.now()).toISOString(), txHash: null, name: "", invoiceId: s.invoiceId, data: { ...state, missedAfterLedger: this.seenTo } };
      if (!this.add(s, e, "invoice.caught_up", e.id)) continue;
      s.caughtUp = true;
      changed.add(s);
      news.push([s, e, "invoice.caught_up"]);
    }
    for (const e of events) {
      const s = this.subs.get(e.invoiceId);
      const type = EVENT_TYPE[e.name];
      if (!s || !type || s.closed) continue;
      if (this.add(s, e, type, e.id)) {
        changed.add(s);
        news.push([s, e, type]);
        if (type === "milestone.released" && ++s.releasedCount >= s.milestones && !s.caughtUp) this.add(s, e, "invoice.completed", `${e.id}:completed`);
      }
    }
    // After a gap the count is short, so the invoice itself says when it is over.
    for (const s of changed) {
      if (!s.caughtUp || !this.o.readState || s.events.some((x) => ENDS.has(x.type))) continue;
      const { status } = states.get(s.invoiceId) ?? (await this.o.readState(s.invoiceId));
      const type = status === "Completed" ? "invoice.completed" : status === "Refunded" ? "invoice.refunded" : null;
      const last = s.events.at(-1)!;
      if (type) this.add(s, { id: "", ledger: last.ledger, closedAt: new Date(this.now()).toISOString(), txHash: last.txHash, name: "", invoiceId: s.invoiceId, data: {} }, type, `${s.invoiceId}:${type}`);
    }
    // Later than the adds: a crash in between reads the same ledgers again.
    for (const s of changed) await this.save(s);
    this.scannedTo = Math.max(this.scannedTo, scannedTo);
    this.seenTo = Math.max(this.seenTo, this.scannedTo);
    if (this.notedTo === 0 || missed.length > 0 || this.seenTo - this.notedTo >= SCAN_NOTE_LEDGERS) {
      try {
        await this.o.store.put(SCAN_KEY, { ledger: this.seenTo });
        this.notedTo = this.seenTo;
      } catch {
        // The next scan writes it. An older mark only makes a later gap look longer.
      }
    }
    for (const [s, e, type] of news) await this.tellChats(s, e, type);
    for (const s of changed) {
      if (!s.url && s.events.some((x) => ENDS.has(x.type))) {
        // Nobody to answer: the chats have the last news, so the invoice and its chat ids need no more care.
        s.closed = true;
        s.chats = [];
        await this.save(s);
      }
    }
  }

  private add(s: Subscription, e: LedgerEvent, type: WebhookEventType, source: string): boolean {
    const id = `evt_${createHash("sha256").update(source).digest("hex").slice(0, 24)}`;
    if (s.events.some((x) => x.id === id)) return false;
    const payloadJson = JSON.stringify({
      id,
      type,
      created: Math.floor(Date.parse(e.closedAt) / 1000),
      livemode: false,
      network: "stellar-testnet",
      test: false,
      data: { invoiceId: s.invoiceId, summary: `Invoice #${s.invoiceId} ${SUMMARY[type]}`, txHash: e.txHash, ledger: e.ledger, ...(plain(e.data) as object) },
    });
    s.events.push({ id, type, ledger: e.ledger, txHash: e.txHash, payloadJson, attempts: 0, lastStatus: null, lastError: null, firstTriedAt: null, nextAttemptAt: this.now(), deliveredAt: null, stopped: false });
    return true;
  }

  private async deliver(s: Subscription): Promise<void> {
    if (!s.url || this.sending.has(s.invoiceId)) return;
    this.sending.add(s.invoiceId);
    try {
      await this.sendDue(s);
    } finally {
      this.sending.delete(s.invoiceId);
    }
  }

  private async sendDue(s: Subscription): Promise<void> {
    for (;;) {
      const d = s.events.find((x) => x.deliveredAt === null);
      if (!d || d.stopped || (d.nextAttemptAt ?? 0) > this.now()) break;
      const demo = s.url === DEMO_STUDIO;
      const url = demo ? this.o.demoUrl?.(s.invoiceId) : s.url;
      if (!url) break;
      d.attempts++;
      d.firstTriedAt ??= this.now();
      const r = await this.send(
        url,
        {
          [WEBHOOK_SIGNATURE_HEADER]: signPayload(Buffer.from(this.secretFor(s.invoiceId, s.url), "utf8"), d.payloadJson),
          [WEBHOOK_EVENT_HEADER]: d.type,
          [DELIVERY_ATTEMPT_HEADER]: String(d.attempts),
        },
        d.payloadJson,
      );
      d.lastStatus = r.status;
      d.lastError = r.error;
      if (r.status !== null && r.status >= 200 && r.status < 300) {
        d.deliveredAt = this.now();
        d.nextAttemptAt = null;
        if (ENDS.has(d.type)) s.closed = true;
      } else if (this.now() - d.firstTriedAt > GIVE_UP_AFTER_MS) {
        d.stopped = true;
        d.nextAttemptAt = null;
      } else {
        const waits: readonly number[] = demo ? DEMO_RETRY_MS : RETRY_MS;
        const wait = this.now() - d.firstTriedAt > DAILY_AFTER_MS ? DAY_MS : waits[Math.min(d.attempts, waits.length) - 1]!;
        d.nextAttemptAt = this.now() + wait;
        this.at(wait + 20);
      }
      this.log(`invoice #${s.invoiceId} ${d.type} try ${d.attempts}: ${r.status ?? r.error}`);
      await this.save(s);
      if (d.deliveredAt === null) break;
    }
  }

  /** Sends what is waiting now instead of at its next turn, and starts what had stopped. */
  async retry(invoiceId: number): Promise<void> {
    const s = this.subs.get(invoiceId);
    if (!s?.url) return;
    for (const d of s.events) {
      if (d.deliveredAt !== null) continue;
      if (d.stopped) d.firstTriedAt = null;
      d.stopped = false;
      d.nextAttemptAt = this.now();
    }
    await this.tick();
  }

  /** Writes of one invoice go out one after the other, each with the newest state. */
  private save(s: Subscription): Promise<void> {
    const write = (this.writes.get(s.invoiceId) ?? Promise.resolve()).then(async () => {
      try {
        await this.o.store.put(`sub:${s.invoiceId}`, s);
      } catch (e) {
        console.warn(`[delivery] invoice #${s.invoiceId} could not be stored: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (this.writes.get(s.invoiceId) === write) this.writes.delete(s.invoiceId);
    });
    this.writes.set(s.invoiceId, write);
    return write;
  }

  private describeEndpoint(s: Subscription): string {
    return s.url === DEMO_STUDIO ? DEMO_STUDIO : new URL(s.url).host;
  }

  /** What anyone may see about an invoice's notifications: the host, never the full address or the secret. */
  status(invoiceId: number) {
    const s = this.subs.get(invoiceId);
    if (!s?.url) return null;
    return {
      invoiceId,
      endpoint: this.describeEndpoint(s),
      demo: s.url === DEMO_STUDIO,
      closed: s.closed,
      events: s.events.map((d) => ({
        id: d.id,
        type: d.type,
        ledger: d.ledger,
        txHash: d.txHash,
        attempts: d.attempts,
        lastStatus: d.lastStatus,
        lastError: d.lastError,
        nextAttemptAt: d.nextAttemptAt === null ? null : new Date(d.nextAttemptAt).toISOString(),
        deliveredAt: d.deliveredAt === null ? null : new Date(d.deliveredAt).toISOString(),
        stopped: d.stopped,
      })),
    };
  }
}

/**
 * The secret every other one is derived from: signatures of webhooks, and the
 * boxes that hold file keys in the store. It never goes into the store itself.
 * On a developer's machine it gets a file of its own; a server with a remote
 * store has to be given one.
 */
export function deliverySecret(configured: string | undefined, kind: string, ownFile: string): Buffer {
  if (configured) return Buffer.from(configured, "utf8");
  if (kind === "remote") throw new Error("PAIDMARK_WEBHOOK_SECRET is missing. With a remote store it has to be set, so that whoever reads the store cannot open the files in it.");
  try {
    return Buffer.from(readFileSync(ownFile, "utf8").trim(), "hex");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const secret = randomBytes(32);
  mkdirSync(dirname(ownFile), { recursive: true });
  writeFileSync(ownFile, secret.toString("hex"), { mode: 0o600 });
  return secret;
}

export type DeliveryStatus = NonNullable<ReturnType<DeliveryEngine["status"]>>;

/** Picks the store from the environment: a remote one, a file, or memory only. */
export function deliveryStoreFromEnv(env: NodeJS.ProcessEnv, defaultFile: string): { store: DeliveryStore; kind: string } {
  const url = env.PAIDMARK_STORE_URL?.trim();
  const token = env.PAIDMARK_STORE_TOKEN?.trim();
  if (url && token) return { store: new HttpStore(url, token), kind: "remote" };
  return { store: new FileStore(env.PAIDMARK_STORE_FILE?.trim() || defaultFile), kind: "file" };
}
