import { createECDH, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { errorMessage, importSoftwarePasskey, type SoftwarePasskey } from "@paidmark/sdk";
import type { DeliveryStore } from "./delivery.js";
import { HttpError } from "./types.js";

/**
 * Invoices that are already paid and delivered, so a visitor of the demo can
 * look at locked work at once instead of waiting for three transactions.
 *
 * Each one belongs to a passkey account whose first key is held here. When the
 * visitor puts a finger on the page, `rotate_passkey` replaces that key by
 * theirs, and from then on only they can approve. The first key follows from
 * the server's secret and a seed, so no key is ever stored.
 */
export const READY_STOCK = 5;
/** How long an invoice stays with the visitor who looks at it. */
export const READY_LOAN_MS = 15 * 60_000;
/** The review window is 7 days. An older invoice is not handed out any more. */
export const READY_KEEP_MS = 4 * 86_400_000;
const REST_AFTER_FAILURE_MS = 120_000;
/** While a visitor is signing, new invoices wait: both use the same relayer. */
const QUIET_MS = 45_000;
/** After the first press the approval follows within seconds, and nothing may get in its way. */
const SIGNING_MS = 20_000;

export interface ReadyEntry {
  id: number;
  account: string;
  seed: string;
  rpId: string;
  madeAt: number;
  lentAt: number | null;
  ticket: string | null;
  /** Public key of the visitor that owns the account now. */
  takenBy: string | null;
  handTx: string | null;
}

export interface ReadyWork {
  /** Creates the invoice, opens the account that `key` controls and pays from it. Resolves when the work is delivered. */
  make(key: SoftwarePasskey, quiet: () => Promise<void>): Promise<{ id: number; account: string }>;
  /** Whether the invoice still waits for its client and nobody has opened a square of it. */
  untouched(id: number): Promise<boolean>;
  /** `rotate_passkey`, signed by the current key. */
  hand(account: string, current: SoftwarePasskey, next: { credentialIdHex: string; publicKeyHex65: string }): Promise<{ txHash: string }>;
}

/** The first key of an account on the desk. */
export async function deskKey(secret: Uint8Array, seed: string, rpId: string): Promise<SoftwarePasskey> {
  const ecdh = createECDH("prime256v1");
  // A scalar outside the group order has a chance of 2^-32; the counter then gives another one.
  for (let n = 0; ; n++) {
    const scalar = createHmac("sha256", secret).update(`paidmark-ready-desk-v1:${seed}:${n}`).digest();
    try {
      ecdh.setPrivateKey(scalar);
    } catch {
      continue;
    }
    const pub = ecdh.getPublicKey();
    const b64 = (b: Buffer) => b.toString("base64url");
    return importSoftwarePasskey({
      credentialIdHex: seed,
      publicKeyHex: pub.toString("hex"),
      rpId,
      privateJwk: { kty: "EC", crv: "P-256", d: b64(scalar), x: b64(pub.subarray(1, 33)), y: b64(pub.subarray(33)), ext: true, key_ops: ["sign"] },
    });
  }
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export class ReadyDesk {
  private readonly entries = new Map<number, ReadyEntry>();
  private readonly handing = new Map<number, Promise<ReadyEntry>>();
  private filling: Promise<void> | null = null;
  private restUntil = 0;
  private lastVisit = 0;
  private lastPress = 0;

  constructor(
    private readonly store: DeliveryStore,
    private readonly secret: Uint8Array,
    private readonly rpId: string,
    private readonly work: ReadyWork,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  async load(): Promise<void> {
    for (const { value } of await this.store.list("ready:")) {
      const e = value as ReadyEntry;
      this.entries.set(e.id, e);
    }
  }

  private save(e: ReadyEntry): Promise<void> {
    return this.store.put(`ready:${e.id}`, e);
  }

  private free(e: ReadyEntry): boolean {
    return !e.takenBy && e.rpId === this.rpId && this.now() - e.madeAt < READY_KEEP_MS && (e.lentAt === null || this.now() - e.lentAt > READY_LOAN_MS);
  }

  /** Lends an invoice to a visitor, or null when none is ready. The ticket proves later that it is the same visitor. */
  async lend(rpId: string): Promise<{ invoiceId: number; account: string; ticket: string } | null> {
    this.lastVisit = this.now();
    try {
      if (rpId !== this.rpId) return null;
      for (const e of [...this.entries.values()].filter((x) => this.free(x)).sort((a, b) => a.madeAt - b.madeAt)) {
        const returned = e.lentAt !== null;
        // Taken off the desk before the first `await`, so two visitors never get the same one.
        e.lentAt = this.now();
        e.ticket = randomBytes(24).toString("base64url");
        // The visitor before opened squares and left: it stays off the desk, because a new one gets all five.
        if (returned && !(await this.work.untouched(e.id).catch(() => false))) {
          e.lentAt = this.now() + READY_KEEP_MS;
          continue;
        }
        await this.save(e);
        return { invoiceId: e.id, account: e.account, ticket: e.ticket };
      }
      return null;
    } finally {
      void this.fill();
    }
  }

  /** Makes the visitor's passkey the only key of the account. Asking again with the same key answers the same. */
  async take(id: number, ticket: string, next: { credentialIdHex: string; publicKeyHex65: string }): Promise<{ account: string; txHash: string }> {
    this.lastVisit = this.lastPress = this.now();
    const e = this.entries.get(id);
    if (!e?.ticket || !same(e.ticket, ticket)) throw new HttpError(403, "this invoice is not lent to you, open a new one from the first page", "NotYours");
    const wanted = next.publicKeyHex65.toLowerCase();
    if (!e.takenBy) {
      let p = this.handing.get(id);
      if (!p) {
        p = (async () => {
          const { txHash } = await this.work.hand(e.account, await deskKey(this.secret, e.seed, e.rpId), next);
          e.takenBy = wanted;
          e.handTx = txHash;
          await this.save(e);
          return e;
        })().finally(() => this.handing.delete(id));
        this.handing.set(id, p);
      }
      await p;
    }
    if (e.takenBy !== wanted) throw new HttpError(409, "another key controls this account already", "AlreadyTaken");
    return { account: e.account, txHash: e.handTx! };
  }

  /** Waits while a visitor signs, and while one looks around, unless the desk is empty and the next one would find nothing. */
  private async quiet(): Promise<void> {
    const busy = () => this.now() - this.lastPress < SIGNING_MS || (this.stock > 0 && this.now() - this.lastVisit < QUIET_MS);
    while (busy()) await this.sleep(3_000);
  }

  /** Puts new invoices on the desk until the stock is full. One at a time. */
  fill(): Promise<void> {
    this.filling ??= (async () => {
      while (this.now() >= this.restUntil && [...this.entries.values()].filter((e) => this.free(e)).length < READY_STOCK) {
        const seed = randomBytes(16).toString("hex");
        try {
          await this.quiet();
          const { id, account } = await this.work.make(await deskKey(this.secret, seed, this.rpId), () => this.quiet());
          const e: ReadyEntry = { id, account, seed, rpId: this.rpId, madeAt: this.now(), lentAt: null, ticket: null, takenBy: null, handTx: null };
          this.entries.set(id, e);
          await this.save(e);
        } catch (e) {
          this.restUntil = this.now() + REST_AFTER_FAILURE_MS;
          console.warn(`[ready-desk] no invoice was prepared, next try in 2 minutes: ${errorMessage(e)}`);
        }
      }
    })().finally(() => (this.filling = null));
    return this.filling;
  }

  get stock(): number {
    return [...this.entries.values()].filter((e) => this.free(e)).length;
  }
}
