import { join } from "node:path";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { makeParcel, openParcel, packParcel, parcelHash } from "@paidmark/sdk";
import { createApp } from "../src/app.js";
import { MemoryStore } from "../src/delivery.js";
import { DEMO_LINK_SECRET, DemoWork } from "../src/demo-work.js";
import { REPO_ROOT } from "../src/env.js";
import { ParcelDesk } from "../src/parcels.js";
import { listen, makeService } from "./helpers.js";

const LINK = "abcdefghijklmnopqrstuv";
const FILE = new TextEncoder().encode("the finished work");
let server: Server | undefined;
afterEach(() => void server?.close());

async function shop(status: () => string, review: Record<string, unknown>) {
  const desk = new ParcelDesk({ store: new MemoryStore(), secret: Buffer.from("k"), escrow: "CESCROW", reviewOf: async () => [review] as never, leadOf: async () => "GSTUDIO" });
  const service = makeService({
    getInvoice: async (id) =>
      ({ invoice: { id: String(id), status: status(), reference: "Brand sheet", milestones: [{ label: "Brand sheet no. 7", bps: 10_000 }], invoice_amount_e7: "20000000", invoice_currency: "EUR" }, milestoneReview: [review] }) as never,
  });
  const l = await listen(createApp(service, { parcels: desk, exampleHtml: join(REPO_ROOT, "examples", "locked-sale.html") }));
  server = l.server;
  return { desk, base: l.base, look: (link?: string) => fetch(`${l.base}/embed/locked/1052`, { headers: { origin: "https://shop.example", ...(link ? { "x-paidmark-link": link } : {}) } }) };
}

describe("a locked file on somebody else's website", () => {
  it("follows the sale from the first look to the open file, and keeps the preview for the holder of the link", async () => {
    const parcel = await makeParcel({ escrow: "CESCROW", invoice: 1052, milestone: 0, name: "sheet.png", type: "image/png", file: FILE, preview: { bytes: Uint8Array.of(1, 2, 3), type: "image/webp" }, linkSecret: LINK });
    const review: Record<string, unknown> = { milestone_index: 0, released: false, file_hash: null, key_hash: null, pieces_root: null, file_key: null, awarded_at: "0", opened_at: "0" };
    let status = "Draft";
    const s = await shop(() => status, review);
    const state = async (link?: string) => (await (await s.look(link)).json()) as { state: string; preview: string | null };

    const first = await s.look();
    expect(first.headers.get("access-control-allow-origin")).toBe("*");
    expect(first.headers.get("access-control-allow-credentials")).toBeNull();
    expect(await first.json()).toEqual({ invoiceId: 1052, state: "unpaid", label: "Brand sheet", amount: "2.00 EUR", preview: null });
    status = "Funded";
    expect((await state()).state).toBe("working");
    Object.assign(review, { file_hash: await parcelHash(parcel.slip), key_hash: parcel.slip.key, pieces_root: parcel.slip.pieces });
    await s.desk.accept(1052, 0, packParcel(parcel));
    expect(await state()).toMatchObject({ state: "locked", preview: null });
    expect(await state(LINK)).toMatchObject({ state: "locked", preview: "data:image/webp;base64,AQID" });
    Object.assign(review, { released: true, file_key: parcel.keyHex });
    status = "Completed";
    // The website learns that it was paid. The key and the file stay on Paidmark's page.
    const text = await (await s.look(LINK)).text();
    expect(text).toContain('"open"');
    expect(text).not.toContain(parcel.keyHex!);
    status = "Refunded";
    expect((await state()).state).toBe("ended");
  });

  it("lets a shop create an invoice from the buyer's browser, and serves the example under a strict policy", async () => {
    const { base } = await shop(() => "Draft", {});
    const ask = await fetch(`${base}/api/invoices/create`, { method: "OPTIONS", headers: { origin: "https://shop.example" } });
    expect([ask.status, ask.headers.get("access-control-allow-origin"), ask.headers.get("access-control-allow-headers")]).toEqual([204, "*", "content-type"]);
    // Nothing else of the API opens itself to other websites.
    const other = await fetch(`${base}/api/invoices/1052`, { headers: { origin: "https://shop.example" } });
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
    const page = await fetch(`${base}/example/shop`);
    const csp = page.headers.get("content-security-policy")!;
    expect(csp.match(/script-src 'self' 'sha256-[A-Za-z0-9+/]{43}='/)).toBeTruthy();
    expect(csp).not.toMatch(/script-src[^;]*unsafe/);
    expect(await page.text()).toContain("/embed/paidmark-button.js");
  });

  it("never gives two buyers the same locked copy: one buyer's key does not open the other's", async () => {
    const work = new DemoWork(Buffer.from("k"), "CESCROW");
    const studio = [await work.parcel(1, 0, "final"), await work.parcel(2, 0, "final")];
    const sellers = await Promise.all([1, 2].map((invoice) => makeParcel({ escrow: "CESCROW", invoice, milestone: 0, name: "a", type: "b", file: FILE, linkSecret: DEMO_LINK_SECRET })));
    for (const [a, b] of [studio, sellers] as const) {
      expect(a!.slip.file).toBe(b!.slip.file);
      expect(a!.slip.pieces).not.toBe(b!.slip.pieces);
      await expect(openParcel(b!.slip, b!.leaves, b!.sealed, a!.keyHex!)).rejects.toThrow();
    }
  });
});
