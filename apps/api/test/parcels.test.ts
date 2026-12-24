import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeParcel, openSealed, packParcel, parcelHash, type Parcel } from "@paidmark/sdk";
import { createApp } from "../src/app.js";
import { FileStore, MemoryStore, scopedStore } from "../src/delivery.js";
import { ParcelDesk } from "../src/parcels.js";
import type { MilestoneReviewJson } from "../src/types.js";
import { makeService } from "./helpers.js";

const ESCROW = "CESCROW";
const LINK = "abcdefghijklmnopqrstuv";
const SECRET = Buffer.from("server secret");
const FILE = new TextEncoder().encode("the finished work ".repeat(90_000)); // two rows in the store

let review: MilestoneReviewJson;
/** False when a split gave the milestone back to the client whole. */
let paidOut = true;
let parcel: Parcel;
let store: MemoryStore;
const desk = (max?: number, s = store) => new ParcelDesk(s, SECRET, ESCROW, async () => [review], async () => (review.released && paidOut ? [0] : []), max);
let server: Server | undefined;
/** The API on a free port; returns a call with the client's link in the header the page uses. */
async function app(d = desk()) {
  server = createApp(makeService(), { parcels: d }).listen(0, "127.0.0.1");
  await new Promise((ready) => server!.once("listening", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/invoices`;
  return {
    get: (path: string, link?: string) => fetch(`${base}/${path}`, { headers: link ? { "x-paidmark-link": link } : {} }),
    send: (body: Uint8Array, idx = 0) => fetch(`${base}/1052/milestones/${idx}/parcel`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(body) }),
  };
}
afterEach(() => void server?.close());

beforeEach(async () => {
  paidOut = true;
  store = new MemoryStore();
  parcel = await makeParcel({ escrow: ESCROW, invoice: 1052, milestone: 0, name: "logo.zip", type: "application/zip", file: FILE, preview: { bytes: Uint8Array.of(1, 2, 3), type: "image/webp" }, linkSecret: LINK });
  review = { milestone_index: 0, released: false, delivered_at: "1", review_ends_at: "2", disputed: false, disputed_at: "0", dispute_timeout_at: "0", file_hash: await parcelHash(parcel.slip), payer_offer: null, contractor_offer: null };
});

describe("sealed deliveries", () => {
  it("shows the client the marked preview, and opens the file only after the contract has paid", async () => {
    const a = await app();
    expect((await a.send(packParcel(parcel))).status).toBe(200);
    const seen = (await (await a.get("1052/parcels", LINK)).json()) as { parcels: unknown[] };
    expect(seen.parcels).toMatchObject([{ milestone: 0, locked: false, preview: "data:image/webp;base64,AQID", slip: { name: "logo.zip", size: FILE.length } }]);
    const early = await a.get("1052/milestones/0/parcel", LINK);
    expect(early.status).toBe(403);
    expect(early.headers.get("x-paidmark-key")).toBeNull();
    review.released = true;
    paidOut = false;
    expect((await a.get("1052/milestones/0/parcel", LINK)).status).toBe(403);
    paidOut = true;
    const paid = await a.get("1052/milestones/0/parcel", LINK);
    expect(paid.status).toBe(200);
    const file = await openSealed(new Uint8Array(await paid.arrayBuffer()), paid.headers.get("x-paidmark-key")!);
    expect(Buffer.from(file).equals(Buffer.from(FILE))).toBe(true);
  });

  it("tells someone without the client's link only that something was delivered", async () => {
    const a = await app();
    await a.send(packParcel(parcel));
    review.released = true;
    for (const link of [undefined, "zzzzzzzzzzzzzzzzzzzzzz"]) {
      expect(await (await a.get("1052/parcels", link)).json()).toEqual({ parcels: [{ milestone: 0, locked: true }] });
      const file = await a.get("1052/milestones/0/parcel", link);
      expect(file.status).toBe(403);
      expect(await file.json()).toMatchObject({ code: "LinkNeeded" });
    }
    expect(await (await a.get("1099/parcels")).json()).toEqual({ parcels: [] });
  });

  it("takes only the delivery whose hash is on the ledger, for the milestone it names", async () => {
    const a = await app();
    const other = await makeParcel({ escrow: ESCROW, invoice: 1052, milestone: 0, name: "logo.zip", type: "application/zip", file: Uint8Array.of(9), linkSecret: LINK });
    const refused = await a.send(packParcel(other));
    expect(refused.status).toBe(422);
    expect(JSON.stringify(await refused.json())).toContain("not the delivery whose hash is on the ledger");
    expect((await a.send(packParcel(parcel), 1)).status).toBe(400);
    expect((await a.send(Uint8Array.of(0, 0, 0, 0))).status).toBe(400);
    review.file_hash = null;
    expect((await a.send(packParcel(parcel))).status).toBe(422);
    expect(await (await a.get("1052/parcels", LINK)).json()).toEqual({ parcels: [] });
  });

  it("finds its files again after a restart, from a disk too, and keeps no key in clear", async () => {
    const dir = mkdtempSync(join(tmpdir(), "parcels-"));
    try {
      for (const make of [() => store, () => new FileStore(join(dir, "store.json"))]) {
        const first = make();
        await desk(undefined, scopedStore(first, ESCROW) as MemoryStore).accept(1052, 0, packParcel(parcel));
        expect(JSON.stringify(await first.list(""))).not.toContain(parcel.keyHex);
        const later = desk(undefined, scopedStore(make(), ESCROW) as MemoryStore);
        await later.load();
        review.released = true;
        const { sealed, keyHex } = await later.open(1052, 0, LINK);
        expect(keyHex).toBe(parcel.keyHex);
        expect(sealed.equals(Buffer.from(parcel.sealed))).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says when it has no more room, and accepts the same delivery twice without writing again", async () => {
    await expect(desk(1_000).accept(1052, 0, packParcel(parcel))).rejects.toMatchObject({ status: 507 });
    const d = desk();
    const { checkedAt } = await d.accept(1052, 0, packParcel(parcel));
    store.putBytes = async () => {
      throw new Error("written twice");
    };
    expect(await d.accept(1052, 0, packParcel(parcel))).toEqual({ checkedAt });
  });
});
