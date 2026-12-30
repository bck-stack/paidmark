import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { DeliveryStore } from "./delivery.js";
import { WEBHOOK_SIGNATURE_HEADER, verifyPayload } from "./webhooks.js";

/**
 * The server of a studio, as a visitor of the demo sees it. It is a receiver
 * like any other: signed requests come in over HTTP and a repeat changes
 * nothing. When it hears that money is in escrow it delivers the next
 * milestone. A switch takes it offline, and then it answers 503.
 */
/** The demo studio takes any split that leaves it at least half, and asks for half otherwise. */
export const STUDIO_MIN_SPLIT_BPS = 5_000;
export const DEMO_OFFLINE_MAX_MS = 10 * 60_000;

interface Desk {
  offlineUntil: number | null;
  turnedAway: number;
  repeats: number;
  seen: string[];
  started: boolean;
  /** Milestones the studio has delivered for review. */
  delivered?: number[];
}

/** Marks the next open milestone delivered on-chain. Null when there is nothing to deliver. */
export type DeliverWork<T extends { milestoneIndex: number }> = (invoiceId: number) => Promise<T | null>;

export class DemoStudio<T extends { milestoneIndex: number } = { milestoneIndex: number }> {
  private readonly desks = new Map<number, Desk>();
  private readonly delivering = new Map<number, Promise<T | null>[]>();
  constructor(
    private readonly store: DeliveryStore,
    private readonly secretFor: (invoiceId: number) => string,
    private readonly now: () => number = Date.now,
    private readonly work?: DeliverWork<T>,
    /** Answers a split the client offers for a milestone. */
    private readonly answerOffer?: (invoiceId: number, milestoneIndex: number) => Promise<unknown>,
    /** Answers a sealed offer with one of its own, then opens it. */
    private readonly answerSeal?: (invoiceId: number, milestoneIndex: number) => Promise<unknown>,
  ) {}

  async load(): Promise<void> {
    for (const { key, value } of await this.store.list("studio:")) this.desks.set(Number(key.slice("studio:".length)), value as Desk);
  }

  private desk(id: number): Desk {
    let d = this.desks.get(id);
    if (!d) this.desks.set(id, (d = { offlineUntil: null, turnedAway: 0, repeats: 0, seen: [], started: false }));
    if (d.offlineUntil !== null && this.now() >= d.offlineUntil) d.offlineUntil = null;
    return d;
  }

  private async save(id: number): Promise<void> {
    await this.store.put(`studio:${id}`, this.desk(id));
  }

  async setOnline(id: number, online: boolean): Promise<void> {
    this.desk(id).offlineUntil = online ? null : this.now() + DEMO_OFFLINE_MAX_MS;
    await this.save(id);
  }

  /** Handles one webhook request and returns the HTTP status to answer with. */
  async receive(id: number, body: string, signature: string): Promise<number> {
    const d = this.desk(id);
    if (d.offlineUntil !== null) {
      d.turnedAway++;
      return 503;
    }
    if (!verifyPayload(Buffer.from(this.secretFor(id), "utf8"), body, signature)) return 401;
    const event = JSON.parse(body) as { id: string; type: string; data: { invoiceId: number; milestone_index?: number; payout_amount?: string; from?: string; status?: string; milestones?: { milestone_index: number; delivered: boolean }[] } };
    if (event.data.invoiceId !== id) return 400;
    if (d.seen.includes(event.id)) {
      d.repeats++;
      return 204;
    }
    d.seen.push(event.id);
    if (event.type === "invoice.funded" || event.type === "invoice.reconciled") d.started = true;
    const idx = event.data.milestone_index;
    // On disk before the 204: an acknowledged event is never sent again.
    if (event.type === "milestone.delivered" && typeof idx === "number") this.noteDelivered(d, idx);
    // After a long gap one message stands for all that was missed.
    const back = event.type === "invoice.caught_up";
    if (back) {
      if (event.data.status !== "Draft") d.started = true;
      for (const m of event.data.milestones ?? []) if (m.delivered) this.noteDelivered(d, m.milestone_index);
    }
    await this.save(id);
    if (event.type === "invoice.funded" || event.type === "invoice.reconciled" || event.type === "milestone.released" || (back && d.started)) {
      // The answer does not wait for the transaction. A failed try can be repeated with `deliver`.
      this.deliver(id).catch((e: unknown) => console.warn(`[demo-studio] delivery for invoice #${id} failed: ${e instanceof Error ? e.message : String(e)}`));
    }
    if (event.type === "milestone.split_offered" && typeof idx === "number") {
      this.answerOffer?.(id, idx).catch((e: unknown) => console.warn(`[demo-studio] the split offer for invoice #${id} was not answered: ${e instanceof Error ? e.message : String(e)}`));
    }
    if (event.type === "milestone.offer_sealed" && typeof idx === "number") {
      this.answerSeal?.(id, idx).catch((e: unknown) => console.warn(`[demo-studio] the sealed offer for invoice #${id} was not answered: ${e instanceof Error ? e.message : String(e)}`));
    }
    return 204;
  }

  private noteDelivered(d: Desk, idx: number): void {
    d.delivered ??= [];
    if (!d.delivered.includes(idx)) d.delivered.push(idx);
  }

  /**
   * Delivers the next open milestone. A call during a delivery waits for it and
   * looks once more, because the milestone may have been paid in the meantime.
   */
  deliver(id: number): Promise<T | null> {
    const { work } = this;
    if (!work) return Promise.resolve(null);
    const queue = this.delivering.get(id) ?? [];
    if (queue.length > 1) return queue[1]!;
    const p: Promise<T | null> = (queue[0] ?? Promise.resolve(null))
      .catch(() => null)
      .then(() => work(id))
      .then(async (r) => {
        if (r) {
          this.noteDelivered(this.desk(id), r.milestoneIndex);
          await this.save(id);
        }
        return r;
      })
      .finally(() => {
        queue.shift();
        if (queue.length === 0) this.delivering.delete(id);
      });
    queue.push(p);
    this.delivering.set(id, queue);
    return p;
  }

  status(id: number) {
    const d = this.desk(id);
    return {
      online: d.offlineUntil === null,
      backAt: d.offlineUntil === null ? null : new Date(d.offlineUntil).toISOString(),
      turnedAway: d.turnedAway,
      received: d.seen.length,
      repeats: d.repeats,
      started: d.started,
      delivered: [...(d.delivered ?? [])].sort((a, b) => a - b),
    };
  }
}

/**
 * The demo studio's own HTTP server, on a loopback port apart from the public
 * API: the webhook reaches it the way it would reach any other machine.
 */
export async function serveDemoStudio(studio: DemoStudio): Promise<{ url: (invoiceId: number) => string; close: () => void }> {
  const server = createServer((req, res) => {
    const id = Number(/^\/webhooks\/(\d{1,10})$/.exec(req.url ?? "")?.[1]);
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => {
      body += c;
      if (body.length > 64_000) req.destroy();
    });
    req.on("end", () => {
      const signature = req.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()];
      const answer = req.method === "POST" && id ? studio.receive(id, body, typeof signature === "string" ? signature : "") : Promise.resolve(404);
      answer.then(
        (status) => res.writeHead(status).end(),
        (e: unknown) => {
          console.warn(`[demo-studio] webhook of invoice #${id} failed: ${e instanceof Error ? e.message : String(e)}`);
          res.writeHead(500).end();
        },
      );
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  server.unref();
  const { port } = server.address() as AddressInfo;
  return { url: (id) => `http://127.0.0.1:${port}/webhooks/${id}`, close: () => server.close() };
}
