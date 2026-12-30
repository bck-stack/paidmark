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
/** `spoiled`: from a studio that delivers a broken file, so that a visitor can watch the money come back. */
export type ReadyKind = "sound" | "spoiled";
export const READY_STOCK: Record<ReadyKind, number> = { sound: 8, spoiled: 3 };
/** How long an invoice stays with the visitor who looks at it. */
export const READY_LOAN_MS = 15 * 60_000;
/** The review window is 7 days. An older invoice is not handed out any more. */
export const READY_KEEP_MS = 4 * 86_400_000;
/** An invoice gets its successor this long before it leaves the desk, so days without a visitor never empty it. */
export const READY_RENEW_MS = 12 * 3_600_000;
const REST_AFTER_FAILURE_MS = 120_000;
/** Questions to the ledger that `tidy` has open at once. */
const TIDY_AT_ONCE = 4;

export interface ReadyEntry {
  id: number;
  kind: ReadyKind;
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
  make(key: SoftwarePasskey, kind: ReadyKind): Promise<{ id: number; account: string }>;
  /** Whether the invoice still waits for its client and nobody has opened a sample of it. */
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
  /** Entries this run has made or looked at. An older one may come from a server with other keys, which cannot open its file. */
  private readonly known = new Set<number>();
  /** When `tidy` last asked about an entry. */
  private readonly looked = new Map<number, number>();

  constructor(
    private readonly store: DeliveryStore,
    private readonly secret: Uint8Array,
    private readonly rpId: string,
    private readonly work: ReadyWork,
    private readonly now: () => number = Date.now,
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

  /** True while no visitor had it and this run knows it, so nothing has to be asked before it is lent. */
  private fresh(e: ReadyEntry): boolean {
    return e.lentAt === null && this.known.has(e.id);
  }

  /** Takes the invoices off the desk whose samples a visitor opened, so that nobody waits for this question. */
  async tidy(): Promise<void> {
    const waiting = [...this.entries.values()];
    const worker = async () => {
      for (let e = waiting.shift(); e; e = waiting.shift()) {
        if (!this.free(e) || this.fresh(e) || this.now() - (this.looked.get(e.id) ?? -Infinity) < READY_LOAN_MS) continue;
        this.looked.set(e.id, this.now());
        const before = e.lentAt;
        const untouched = await this.work.untouched(e.id).catch(() => null);
        // A visitor may have got it in the meantime.
        if (untouched === null || e.lentAt !== before || e.takenBy) continue;
        if (untouched) this.known.add(e.id);
        else await this.retire(e);
      }
    };
    await Promise.all(Array.from({ length: TIDY_AT_ONCE }, worker));
  }

  /** Off the desk for good, also after a restart. */
  private async retire(e: ReadyEntry): Promise<void> {
    e.lentAt = this.now() + READY_KEEP_MS;
    await this.save(e).catch(() => undefined);
  }

  /** Lends an invoice to a visitor, or null when none is ready. The ticket proves later that it is the same visitor. */
  async lend(rpId: string, kind: ReadyKind = "sound"): Promise<{ invoiceId: number; account: string; ticket: string } | null> {
    try {
      if (rpId !== this.rpId) return null;
      for (const e of [...this.entries.values()].filter((x) => x.kind === kind && this.free(x)).sort((a, b) => Number(this.fresh(b)) - Number(this.fresh(a)) || a.madeAt - b.madeAt)) {
        const before = e.lentAt;
        // Taken off the desk before the first `await`, so two visitors never get the same one.
        e.lentAt = this.now();
        e.ticket = randomBytes(24).toString("base64url");
        // The visitor before opened samples and left: it stays off the desk, because a new one gets all five.
        if (before !== null || !this.known.has(e.id)) {
          const untouched = await this.work.untouched(e.id).catch(() => null);
          if (!untouched) {
            // Without an answer it goes back on the desk as it was.
            if (untouched === null) e.lentAt = before;
            else await this.retire(e);
            continue;
          }
          this.known.add(e.id);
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

  /** Puts new invoices on the desk until the stock is full. One at a time. */
  fill(): Promise<void> {
    this.filling ??= (async () => {
      await this.tidy();
      for (let kind = this.missing(); kind && this.now() >= this.restUntil; kind = this.missing()) {
        const seed = randomBytes(16).toString("hex");
        try {
          const { id, account } = await this.work.make(await deskKey(this.secret, seed, this.rpId), kind);
          const e: ReadyEntry = { id, kind, account, seed, rpId: this.rpId, madeAt: this.now(), lentAt: null, ticket: null, takenBy: null, handTx: null };
          this.entries.set(id, e);
          this.known.add(id);
          await this.save(e);
        } catch (e) {
          this.restUntil = this.now() + REST_AFTER_FAILURE_MS;
          console.warn(`[ready-desk] no invoice was prepared, next try in 2 minutes: ${errorMessage(e)}`);
        }
      }
    })().finally(() => (this.filling = null));
    return this.filling;
  }

  /** Fills the desk, and answers when the first invoice of this kind is there, or false when none could be made. */
  async prepared(kind: ReadyKind): Promise<boolean> {
    let filling = true;
    void this.fill().finally(() => (filling = false));
    while (filling && this.stock(kind) === 0) await new Promise((r) => setTimeout(r, 250));
    return this.stock(kind) > 0;
  }

  stock(kind: ReadyKind): number {
    return [...this.entries.values()].filter((e) => e.kind === kind && this.free(e)).length;
  }

  private missing(): ReadyKind | null {
    const lasting = (k: ReadyKind) => [...this.entries.values()].filter((e) => e.kind === k && this.free(e) && this.now() - e.madeAt < READY_KEEP_MS - READY_RENEW_MS).length;
    return (Object.keys(READY_STOCK) as ReadyKind[]).find((k) => lasting(k) < READY_STOCK[k]) ?? null;
  }
}
