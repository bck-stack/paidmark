import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeParcel, openSealed, packParcel, parcelHash, sha256HexOf, squareBox, type Parcel } from "@paidmark/sdk";
import sharp from "sharp";
import { createApp } from "../src/app.js";
import { FileStore, MemoryStore, scopedStore } from "../src/delivery.js";
import { DemoWork } from "../src/demo-work.js";
import { ParcelDesk, keepingKey } from "../src/parcels.js";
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
const desk = (max?: number, s = store) => new ParcelDesk(s, SECRET, ESCROW, async () => [review], async () => (review.released && paidOut ? [0] : []), null, max);
let server: Server | undefined;
/** The API on a free port; returns a call with the client's link in the header the page uses. */
async function app(d = desk()) {
  server = createApp(makeService(), { parcels: d }).listen(0, "127.0.0.1");
  await new Promise((ready) => server!.once("listening", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/invoices`;
  return {
    url: (path: string) => `${base}/${path}`,
    get: (path: string, link?: string) => fetch(`${base}/${path}`, { headers: link ? { "x-paidmark-link": link } : {} }),
    send: (body: Uint8Array, idx = 0) => fetch(`${base}/1052/milestones/${idx}/parcel`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(body) }),
  };
}
afterEach(() => void server?.close());

beforeEach(async () => {
  paidOut = true;
  store = new MemoryStore();
  parcel = await makeParcel({ escrow: ESCROW, invoice: 1052, milestone: 0, name: "logo.zip", type: "application/zip", file: FILE, preview: { bytes: Uint8Array.of(1, 2, 3), type: "image/webp" }, linkSecret: LINK });
  review = { milestone_index: 0, released: false, delivered_at: "1", review_ends_at: "2", disputed: false, disputed_at: "0", dispute_timeout_at: "0", file_hash: await parcelHash(parcel.slip), payer_offer: null, contractor_offer: null, key_hash: parcel.slip.key, file_key: null };
});

describe("sealed deliveries", () => {
  it("shows the client the marked preview, and opens the file only after the contract has paid", async () => {
    const a = await app();
    expect((await a.send(packParcel(parcel))).status).toBe(200);
    const seen = (await (await a.get("1052/parcels", LINK)).json()) as { parcels: unknown[] };
    expect(seen.parcels).toMatchObject([{ milestone: 0, locked: false, preview: "data:image/webp;base64,AQID", slip: { name: "logo.zip", size: FILE.length } }]);
    // The sealed file may go ahead of the payment; its key may not.
    const sealed = new Uint8Array(await (await a.get("1052/milestones/0/parcel/sealed", LINK)).arrayBuffer());
    expect(Buffer.from(sealed).equals(Buffer.from(parcel.sealed))).toBe(true);
    const early = await a.get("1052/milestones/0/parcel/key", LINK);
    expect(early.status).toBe(403);
    expect(await early.text()).not.toContain(parcel.keyHex);
    review.released = true;
    paidOut = false;
    expect((await a.get("1052/milestones/0/parcel/key", LINK)).status).toBe(403);
    paidOut = true;
    const { keyHex } = (await (await a.get("1052/milestones/0/parcel/key", LINK)).json()) as { keyHex: string };
    expect(Buffer.from(await openSealed(sealed, keyHex)).equals(Buffer.from(FILE))).toBe(true);
  });

  it("tells someone without the client's link only that something was delivered", async () => {
    const a = await app();
    await a.send(packParcel(parcel));
    review.released = true;
    for (const link of [undefined, "zzzzzzzzzzzzzzzzzzzzzz"]) {
      expect(await (await a.get("1052/parcels", link)).json()).toEqual({ parcels: [{ milestone: 0, locked: true }] });
      for (const part of ["sealed", "key"]) {
        const file = await a.get(`1052/milestones/0/parcel/${part}`, link);
        expect(file.status).toBe(403);
        expect(await file.json()).toMatchObject({ code: "LinkNeeded" });
      }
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
    const { key_hash } = review;
    review.key_hash = "00".repeat(32);
    expect(JSON.stringify(await (await a.send(packParcel(parcel))).json())).toContain("not the one the contract asks for");
    review.key_hash = key_hash;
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
        expect(await later.key(1052, 0, LINK)).toBe(parcel.keyHex);
        expect(Buffer.from(await later.sealed(1052, 0, LINK)).equals(Buffer.from(parcel.sealed))).toBe(true);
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

describe("the key", () => {
  it("goes into the payment only, and never into an error text", async () => {
    const d = desk();
    expect(await d.keyFor(1052, 0, review)).toBeNull();
    await d.accept(1052, 0, packParcel(parcel));
    expect(await d.keyFor(1052, 0, review)).toBe(parcel.keyHex);
    expect(await d.keyFor(1052, 0, { ...review, key_hash: null })).toBeNull();
    expect(await d.keyFor(1052, 0, { ...review, key_hash: "11".repeat(32) })).toBeNull();

    const host = `HostError: Error(Auth, InvalidAction) data:["release_milestone", 1052, 0, Bytes(${parcel.keyHex})]`;
    for (const text of [host, host.slice(0, host.indexOf(parcel.keyHex) + 20)]) {
      const refused = await keepingKey(parcel.keyHex, () => Promise.reject(new Error(text))).catch((e: Error) => e);
      expect(refused).toMatchObject({ status: 422, code: "ApprovalRefused" });
      expect(JSON.stringify([String(refused), (refused as Error).cause ?? null])).not.toContain(parcel.keyHex.slice(0, 8));
    }
    await expect(keepingKey(parcel.keyHex, () => Promise.reject(new Error("fetch failed")))).rejects.toThrow("fetch failed");
  });
});

describe("squares of a picture", () => {
  const GRID = { cols: 4, rows: 3, width: 400, height: 300 };
  /** A picture with a different colour in every corner, as a studio's browser would cut it. */
  async function picture(hue: number) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="hsl(${hue},80%,60%)"/><circle cx="110" cy="90" r="80" fill="hsl(${hue + 120},70%,30%)"/><rect x="230" y="150" width="140" height="120" fill="#fff"/></svg>`;
    const file = new Uint8Array(await sharp(Buffer.from(svg)).png().toBuffer());
    const parts = await Promise.all(
      Array.from({ length: GRID.cols * GRID.rows }, async (_, n) => {
        const { x, y, w, h } = squareBox(GRID, n);
        return new Uint8Array(await sharp(file).extract({ left: x, top: y, width: w, height: h }).jpeg({ quality: 80 }).toBuffer());
      }),
    );
    return { file, parts };
  }
  const pack = async (file: Uint8Array, parts: Uint8Array[]) => {
    parcel = await makeParcel({ escrow: ESCROW, invoice: 1052, milestone: 0, name: "logo.png", type: "image/png", file, squares: { ...GRID, type: "image/jpeg", parts }, linkSecret: LINK });
    Object.assign(review, { file_hash: await parcelHash(parcel.slip), key_hash: parcel.slip.key });
    return packParcel(parcel);
  };

  it("opens five of the client's choice, keeps the choice over a restart, and then no more", async () => {
    const { file, parts } = await picture(20);
    await desk().accept(1052, 0, await pack(file, parts));
    const d = desk();
    await d.load();
    const a = await app(d);
    const tap = async (square: number, link = LINK) => {
      const res = await fetch(a.url("1052/milestones/0/parcel/squares"), { method: "POST", headers: { "content-type": "application/json", "x-paidmark-link": link }, body: JSON.stringify({ square }) });
      return { status: res.status, body: (await res.json()) as any };
    };
    expect((await tap(3, "zzzzzzzzzzzzzzzzzzzzzz")).status).toBe(403);
    expect((await tap(12)).status).toBe(404);
    for (const n of [7, 0, 7, 3, 11]) expect((await tap(n)).status).toBe(200);
    const last = await tap(5);
    expect(last.body.left).toBe(0);
    expect(last.body.opened.map((o: any) => o.n)).toEqual([7, 0, 3, 11, 5]);
    for (const { n, image } of last.body.opened) expect(await sha256HexOf(new Uint8Array(Buffer.from(image.split(",")[1], "base64")))).toBe(parcel.slip.squares!.hashes[n]);
    expect(await tap(6)).toMatchObject({ status: 409, body: { code: "SquaresUsed" } });
    expect((await tap(11)).status).toBe(200);

    const later = desk();
    await later.load();
    expect(await later.view(1052, LINK)).toMatchObject([{ squares: { left: 0, opened: [{ n: 7 }, { n: 0 }, { n: 3 }, { n: 11 }, { n: 5 }] } }]);
  });

  it("refuses squares that were cut from another picture than the locked one", async () => {
    const [mine, nicer] = [await picture(20), await picture(200)];
    await expect(desk().accept(1052, 0, await pack(mine.file, nicer.parts))).rejects.toMatchObject({ status: 422, message: expect.stringContaining("was not cut from the locked file") });
    await expect(desk().accept(1052, 0, await pack(mine.file, mine.parts.map((p, n) => (n === 5 ? nicer.parts[5]! : p))))).rejects.toThrow("square 6");
    await expect(desk().accept(1052, 0, await pack(FILE, mine.parts))).rejects.toThrow("the file is none");
    await expect(desk().accept(1052, 0, await pack(mine.file, mine.parts))).resolves.toBeTruthy();
  });
});

describe("the demo studio's delivery", () => {
  it("is the same on every server, open to everyone, locked until paid, and other for every invoice", async () => {
    const work = () => new DemoWork(Uint8Array.of(1, 2, 3), ESCROW);
    const [one, two] = await Promise.all([work().parcel(1052, 0), work().parcel(1052, 0)]);
    expect(await parcelHash(one.slip)).toBe(await parcelHash(two.slip));
    expect((await work().parcel(1053, 0)).keyHex).not.toBe(one.keyHex);
    Object.assign(review, { file_hash: await parcelHash(one.slip), key_hash: one.slip.key });
    const d = new ParcelDesk(store, SECRET, ESCROW, async () => [review], async () => [], work());
    expect(await d.view(1052, undefined)).toMatchObject([{ milestone: 0, locked: false, slip: { name: "north-quay-first-version.png" }, squares: { opened: [], left: 5 } }]);
    expect((await d.openSquare(1052, 0, 9, undefined)).opened).toMatchObject([{ n: 9 }]);
    expect((await d.view(1052, undefined))[0]).toMatchObject({ squares: { opened: [{ n: 9 }], left: 4 } });
    expect(await d.keyFor(1052, 0, review)).toBe(one.keyHex);
    await expect(d.key(1052, 0, undefined)).rejects.toMatchObject({ status: 403 });
    review.key_hash = "22".repeat(32);
    expect(await d.view(1052, undefined)).toEqual([]);
  });
});
