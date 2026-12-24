import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import type { DeliveryStore } from "./delivery.js";
import { WEBHOOK_SIGNATURE_HEADER, verifyPayload } from "./webhooks.js";

/**
 * The server of a studio, as a visitor of the demo sees it. It is a receiver
 * like any other: signed requests come in over HTTP, a repeat changes nothing,
 * and the files of a milestone open only when the studio has been told that
 * the milestone was paid. When it hears that money is in escrow it delivers
 * the next milestone: the SHA-256 of the file goes on-chain, the client sees a
 * marked preview. A switch takes it offline, and then it answers 503.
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
  files: number[];
  /** Milestones the studio has delivered for review. */
  delivered?: number[];
}

/** Marks the next open milestone delivered on-chain. Null when there is nothing to deliver. */
export type DeliverWork<T extends { milestoneIndex: number }> = (invoiceId: number, fileHash: (milestoneIndex: number) => string) => Promise<T | null>;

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
  ) {}

  async load(): Promise<void> {
    for (const { key, value } of await this.store.list("studio:")) this.desks.set(Number(key.slice("studio:".length)), value as Desk);
  }

  private desk(id: number): Desk {
    let d = this.desks.get(id);
    if (!d) this.desks.set(id, (d = { offlineUntil: null, turnedAway: 0, repeats: 0, seen: [], started: false, files: [] }));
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
    const event = JSON.parse(body) as { id: string; type: string; data: { invoiceId: number; milestone_index?: number; payout_amount?: string; from?: string } };
    if (event.data.invoiceId !== id) return 400;
    if (d.seen.includes(event.id)) {
      d.repeats++;
      return 204;
    }
    d.seen.push(event.id);
    if (event.type === "invoice.funded" || event.type === "invoice.reconciled") d.started = true;
    const idx = event.data.milestone_index;
    // A split can give a milestone back whole; then nothing was bought.
    if (event.type === "milestone.released" && typeof idx === "number" && event.data.payout_amount !== "0" && !d.files.includes(idx)) d.files.push(idx);
    // On disk before the 204: an acknowledged event is never sent again.
    if (event.type === "milestone.delivered" && typeof idx === "number") this.noteDelivered(d, idx);
    await this.save(id);
    if (event.type === "invoice.funded" || event.type === "invoice.reconciled" || event.type === "milestone.released") {
      // The answer does not wait for the transaction. A failed try can be repeated with `deliver`.
      this.deliver(id).catch((e: unknown) => console.warn(`[demo-studio] delivery for invoice #${id} failed: ${e instanceof Error ? e.message : String(e)}`));
    }
    if (event.type === "milestone.split_offered" && typeof idx === "number") {
      this.answerOffer?.(id, idx).catch((e: unknown) => console.warn(`[demo-studio] the split offer for invoice #${id} was not answered: ${e instanceof Error ? e.message : String(e)}`));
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
      .then(() => work(id, (idx) => createHash("sha256").update(this.draw(id, idx)).digest("hex")))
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
      files: [...d.files].sort((a, b) => a - b),
    };
  }

  /** The file of a paid milestone, or null while the studio does not know that it was paid. */
  file(id: number, index: number): string | null {
    return this.desk(id).files.includes(index) ? this.draw(id, index) : null;
  }

  /** The delivered work with a mark across it, for the client's review. */
  preview(id: number, index: number): string | null {
    const d = this.desk(id);
    if (!d.delivered?.includes(index) && !d.files.includes(index)) return null;
    const mark = `<g transform="rotate(-24 160 100)" font-family="sans-serif" font-size="34" font-weight="700" fill="#14213d" fill-opacity=".22" text-anchor="middle"><text x="160" y="72">PREVIEW</text><text x="160" y="142">PREVIEW</text></g>`;
    return this.draw(id, index).replace("Released after the payment.", "Preview, the clean file opens with the payment.").replace("</svg>", `${mark}</svg>`);
  }

  private draw(id: number, index: number): string {
    const hue = (id * 47) % 360;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200" width="640" height="400"><rect width="320" height="200" fill="#fff"/><circle cx="110" cy="90" r="46" fill="hsl(${hue} 70% 45%)"/><path d="M96 90l12 13 22-26" fill="none" stroke="#fff" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/><text x="176" y="86" font-family="sans-serif" font-size="22" font-weight="700" fill="#14213d">Logo</text><text x="176" y="110" font-family="sans-serif" font-size="12" fill="#5b6475">${index === 0 ? "first version" : "final version"}</text><text x="20" y="184" font-family="sans-serif" font-size="9" fill="#8a93a5">Invoice ${id}, milestone ${index + 1}. Released after the payment.</text></svg>`;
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
