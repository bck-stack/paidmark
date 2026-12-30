import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bytesEqual, coverParcel, cutFile, cutPngGrid, decodePng, hexToBytes, linkPass, makeParcel, newLinkSecret, openParcel, openSample, packParcel, parcelHash, sampleKeys, sealedSample, squareBox, uncover, type Parcel } from "@paidmark/sdk";
import sharp from "sharp";
import { createApp } from "../src/app.js";
import { FileStore, MemoryStore, scopedStore } from "../src/delivery.js";
import { DemoWork } from "../src/demo-work.js";
import { KEEP_IDLE_MS, KEEP_SETTLED_MS, ParcelDesk, keepingKey, type OpenSamples, type ParcelDeskOptions } from "../src/parcels.js";
import type { MilestoneReviewJson } from "../src/types.js";
import { makeService } from "./helpers.js";

const ESCROW = "CESCROW";
const LINK = "abcdefghijklmnopqrstuv";
const SECRET = Buffer.from("server secret");
const FILE = new TextEncoder().encode("the finished work ".repeat(90_000)); // two rows in the store

let review: MilestoneReviewJson;
let parcel: Parcel;
let store: MemoryStore;
const desk = (o: Partial<ParcelDeskOptions> = {}) => new ParcelDesk({ store, secret: SECRET, escrow: ESCROW, reviewOf: async () => [review], leadOf: async () => "GSTUDIO", ...o });
/** What the ledger says after the contract set the money aside. */
const award = (bps = 10_000) => Object.assign(review, { awarded_at: "5", award_bps: bps });
/** Puts the delivery on the ledger. */
const commit = async (p: Parcel) => {
  parcel = p;
  Object.assign(review, { file_hash: await parcelHash(p.slip), key_hash: p.slip.key, pieces_root: p.slip.pieces });
  return packParcel(p);
};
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
  store = new MemoryStore();
  review = {
    milestone_index: 0, released: false, delivered_at: "1", review_ends_at: "2", disputed: false, disputed_at: "0", dispute_timeout_at: "0",
    file_hash: null, key_hash: null, pieces_root: null, file_key: null, award_bps: null, awarded_at: "0", opened_at: "0", award_ends_at: "0", award_confirm: null,
    payer_offer: null, contractor_offer: null, payer_sealed: null, contractor_sealed: null,
  };
  await commit(await makeParcel({ escrow: ESCROW, invoice: 1052, milestone: 0, name: "logo.zip", type: "application/zip", file: FILE, preview: { bytes: Uint8Array.of(1, 2, 3), type: "image/webp" }, linkSecret: LINK }));
});

describe("sealed deliveries", () => {
  it("shows the client the marked preview, and gives the key only after the contract has set the money aside", async () => {
    const a = await app();
    expect((await a.send(packParcel(parcel))).status).toBe(200);
    const seen = (await (await a.get("1052/parcels", LINK)).json()) as { parcels: unknown[] };
    expect(seen.parcels).toMatchObject([{ milestone: 0, locked: false, preview: "data:image/webp;base64,AQID", slip: { name: "logo.zip", size: FILE.length } }]);
    // The sealed file may go ahead of the payment; its key may not.
    const sealed = new Uint8Array(await (await a.get("1052/milestones/0/parcel/sealed", LINK)).arrayBuffer());
    expect(Buffer.from(sealed).equals(Buffer.from(parcel.sealed))).toBe(true);
    const key = async () => (await a.get("1052/milestones/0/parcel/key", LINK)).json();
    expect(await key()).toEqual({ keyHex: null, waitsFor: "approval" });
    award(0);
    expect(await key()).toEqual({ keyHex: null, waitsFor: "approval" });
    award();
    const { keyHex } = (await key()) as { keyHex: string };
    const leaves = new Uint8Array(await (await a.get("1052/milestones/0/parcel/leaves", LINK)).arrayBuffer());
    const opened = await openParcel(parcel.slip, leaves, sealed, keyHex);
    expect(opened.bad === null && bytesEqual(opened.file, FILE)).toBe(true);
  });

  it("tells someone without the client's link only that something was delivered", async () => {
    const a = await app();
    await a.send(packParcel(parcel));
    award();
    for (const link of [undefined, "zzzzzzzzzzzzzzzzzzzzzz"]) {
      expect(await (await a.get("1052/parcels", link)).json()).toEqual({ parcels: [{ milestone: 0, locked: true }] });
      for (const part of ["sealed", "leaves", "key"]) {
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
    expect(JSON.stringify(await (await a.send(packParcel(parcel))).json())).toContain("waits for another key");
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
        await desk({ store: scopedStore(first, ESCROW) }).accept(1052, 0, packParcel(parcel));
        expect(JSON.stringify(await first.list(""))).not.toContain(parcel.keyHex);
        const later = desk({ store: scopedStore(make(), ESCROW) });
        await later.load();
        award();
        expect((await later.key(1052, 0, LINK)).keyHex).toBe(parcel.keyHex);
        expect(Buffer.from(await later.sealed(1052, 0, LINK)).equals(Buffer.from(parcel.sealed))).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says when it has no more room, and accepts the same delivery twice without writing again", async () => {
    await expect(desk({ maxTotalBytes: 1_000 }).accept(1052, 0, packParcel(parcel))).rejects.toMatchObject({ status: 507, code: "ParcelsFull" });
    await expect(desk({ maxStudioBytes: 1_000 }).accept(1052, 0, packParcel(parcel))).rejects.toMatchObject({ status: 507, code: "StudioFull" });
    const d = desk();
    const { checkedAt } = await d.accept(1052, 0, packParcel(parcel));
    store.putBytes = async () => {
      throw new Error("written twice");
    };
    expect(await d.accept(1052, 0, packParcel(parcel))).toEqual({ checkedAt });
  });
});

describe("the key", () => {
  it("goes to the ledger only, and never into an error text", async () => {
    const d = desk();
    expect(await d.keyFor(1052, 0, review)).toBeNull();
    await d.accept(1052, 0, packParcel(parcel));
    expect(await d.keyFor(1052, 0, review)).toBe(parcel.keyHex);
    expect(await d.keyFor(1052, 0, { ...review, key_hash: null })).toBeNull();
    expect(await d.keyFor(1052, 0, { ...review, key_hash: "11".repeat(32) })).toBeNull();

    const host = `HostError: Error(Auth, InvalidAction) data:["open_delivery", 1052, 0, Bytes(${parcel.keyHex})]`;
    const key = Buffer.from(hexToBytes(parcel.keyHex!));
    const other = [host.toUpperCase(), `Bytes(${key.toString("base64")})`, `Bytes(${Buffer.concat([Buffer.from("ab"), key]).toString("base64url")})`, `[${[...key].join(", ")}]`, `[${[...key].join(",")}]`];
    for (const text of [host, host.slice(0, host.indexOf(parcel.keyHex!) + 20), ...other]) {
      const refused = await keepingKey(parcel.keyHex, () => Promise.reject(new Error(text))).catch((e: Error) => e);
      expect(refused).toMatchObject({ status: 422, code: "OpeningRefused" });
      expect(JSON.stringify([String(refused), (refused as Error).cause ?? null])).not.toContain(parcel.keyHex!.slice(0, 8));
    }
    await expect(keepingKey(parcel.keyHex, () => Promise.reject(new Error("fetch failed")))).rejects.toThrow("fetch failed");
  });
});

describe("a file under the second lock", () => {
  it("is stored without being readable here, opens its samples on the client's device, and its key still pays the studio", async () => {
    const secret = newLinkSecret();
    const text = new TextEncoder().encode(Array.from({ length: 4000 }, (_, i) => `line ${i} of the report`).join("\n"));
    const made = await makeParcel({ escrow: ESCROW, invoice: 1052, milestone: 0, name: "report.txt", type: "text/plain", file: text, samples: cutFile(text, "report.txt"), linkSecret: secret });
    await commit(made);
    const a = await app();
    expect((await a.send(packParcel(await coverParcel(made, secret)))).status).toBe(200);
    const pass = await linkPass(secret);
    const d = desk();
    await d.load();
    // The secret itself opens nothing here: the page never sends it.
    expect(await d.view(1052, secret)).toEqual([{ milestone: 0, locked: true }]);
    expect(await d.view(1052, pass)).toMatchObject([{ locked: false, samples: { left: 5 } }]);
    const { opened } = await d.openSample(1052, 0, 3, pass);
    expect(opened).toMatchObject([{ n: 3, sealed: "" }]);
    const mine = (await uncover(await d.sealed(1052, 0, pass), secret))!;
    expect(new TextDecoder().decode(openSample(made.slip, made.leaves, 3, sealedSample(made.slip, mine, 3), opened[0]!.keys)!)).toContain("of the report");
    // Nothing in the store leads to the text, with the key or without it.
    const stored = await d.sealed(1052, 0, pass);
    expect(await openParcel(made.slip, made.leaves, stored.slice(0, made.sealed.length), made.keyHex)).toMatchObject({ bad: { piece: 0 } });
    expect(await d.keyFor(1052, 0, review)).toBe(made.keyHex);
    review.file_key = made.keyHex;
    expect(await d.badPiece(1052, 0, review)).toBeNull();
  });
});

describe("a studio that keeps the key on its own device", () => {
  it("answers for the samples and gives the key after the approval, and this server cannot be fooled", async () => {
    const text = new TextEncoder().encode(Array.from({ length: 4000 }, (_, i) => `line ${i} of the report`).join("\n"));
    const cut = cutFile(text, "report.txt")!;
    const made = await makeParcel({ escrow: ESCROW, invoice: 1052, milestone: 0, name: "report.txt", type: "text/plain", file: text, samples: cut, keyAt: "studio", linkSecret: LINK });
    const body = await commit(made);
    // The body that goes to the server holds no key.
    expect(Buffer.from(body).includes(Buffer.from(made.keyHex!, "hex"))).toBe(false);
    expect(Buffer.from(body).toString("latin1")).not.toContain(made.keyHex);
    const d = desk();
    await d.accept(1052, 0, body);
    expect(await d.view(1052, LINK)).toMatchObject([{ compared: null, samples: { opened: [], waiting: [], left: 5 } }]);
    expect(await d.openSample(1052, 0, 2, LINK)).toMatchObject({ opened: [], waiting: [2], left: 4 });

    const keys = sampleKeys(made.slip, made.keyHex!, 2);
    await expect(d.giveSample(1052, 0, 1, keys)).rejects.toMatchObject({ code: "NotChosen" });
    await expect(d.giveSample(1052, 0, 2, keys.map(() => "00".repeat(32)))).rejects.toMatchObject({ code: "WrongKey" });
    await d.giveSample(1052, 0, 2, keys);
    // The answer outlives a restart.
    const later = desk();
    await later.load();
    const [v] = await later.view(1052, LINK);
    const got = (v as { samples: OpenSamples }).samples.opened[0]!;
    const sample = openSample(made.slip, made.leaves, 2, new Uint8Array(Buffer.from(got.sealed, "base64")), got.keys);
    expect(sample && bytesEqual(sample, cut.parts[2]!)).toBe(true);

    expect(await d.keyFor(1052, 0, review)).toBeNull();
    await expect(d.giveKey(1052, 0, made.keyHex!)).rejects.toMatchObject({ code: "TooEarly" });
    award();
    expect(await d.key(1052, 0, LINK)).toEqual({ keyHex: null, waitsFor: "studio" });
    await expect(d.giveKey(1052, 0, "00".repeat(32))).rejects.toMatchObject({ code: "WrongKey" });
    await d.giveKey(1052, 0, made.keyHex!);
    expect(await d.key(1052, 0, LINK)).toEqual({ keyHex: made.keyHex, waitsFor: null });
  });

  it("can lock a broken file, and the first broken piece is found once the key is out", async () => {
    const good = await makeParcel({ escrow: ESCROW, invoice: 1052, milestone: 0, name: "logo.zip", type: "application/zip", file: FILE, keyAt: "studio", linkSecret: LINK });
    const bad = await makeParcel({ escrow: ESCROW, invoice: 1052, milestone: 0, name: "logo.zip", type: "application/zip", file: FILE, keyAt: "studio", spoil: 7, linkSecret: LINK });
    const d = desk();
    for (const [p, piece] of [[good, null], [bad, 7]] as const) {
      await d.accept(1052, 0, await commit(p));
      expect(await d.badPiece(1052, 0, review)).toBeNull();
      expect((await d.badPiece(1052, 0, { ...review, file_key: p.keyHex }))?.piece ?? null).toBe(piece);
    }
    // With the key at the server the same trick fails at the upload.
    const caught = await makeParcel({ escrow: ESCROW, invoice: 1052, milestone: 0, name: "logo.zip", type: "application/zip", file: FILE, spoil: 7, linkSecret: LINK });
    await expect(d.accept(1052, 0, await commit(caught))).rejects.toMatchObject({ status: 422 });
  });
});

describe("room", () => {
  it("deletes the sealed file two weeks after its milestone was settled, and an idle one after months", async () => {
    let now = Date.now();
    const d = desk({ now: () => now, maxStudioBytes: FILE.length + 1_000 });
    await d.accept(1052, 0, packParcel(parcel));
    now += 20 * 86_400_000;
    expect(await d.tidy()).toBe(0);
    review.released = true;
    expect(await d.tidy()).toBe(0);
    now += KEEP_SETTLED_MS + 1;
    expect(await d.tidy()).toBe(1);
    expect(await store.getBytes("file:1052/0/0")).toBeNull();
    expect(await d.view(1052, LINK)).toMatchObject([{ gone: true, slip: { name: "logo.zip" } }]);
    await expect(d.sealed(1052, 0, LINK)).rejects.toMatchObject({ status: 410 });
    // The studio has room again.
    review.released = false;
    await d.accept(1052, 0, packParcel(parcel));
    now += KEEP_IDLE_MS + 1;
    expect(await d.tidy()).toBe(1);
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
    return commit(await makeParcel({ escrow: ESCROW, invoice: 1052, milestone: 0, name: "logo.png", type: "image/png", file, samples: { grid: GRID, type: "image/jpeg", labels: parts.map(() => ""), parts }, linkSecret: LINK }));
  };

  it("opens five of the client's choice, keeps the choice over a restart, and then no more", async () => {
    const { file, parts } = await picture(20);
    await desk().accept(1052, 0, await pack(file, parts));
    const d = desk();
    await d.load();
    const a = await app(d);
    const tap = async (sample: number, link = LINK) => {
      const res = await fetch(a.url("1052/milestones/0/parcel/samples"), { method: "POST", headers: { "content-type": "application/json", "x-paidmark-link": link }, body: JSON.stringify({ sample }) });
      return { status: res.status, body: (await res.json()) as any };
    };
    expect((await tap(3, "zzzzzzzzzzzzzzzzzzzzzz")).status).toBe(403);
    expect((await tap(12)).status).toBe(404);
    for (const n of [7, 0, 7, 3, 11]) expect((await tap(n)).status).toBe(200);
    const last = await tap(5);
    expect(last.body.left).toBe(0);
    expect(last.body.opened.map((o: any) => o.n)).toEqual([7, 0, 3, 11, 5]);
    for (const { n, sealed, keys } of last.body.opened) {
      const got = openSample(parcel.slip, parcel.leaves, n, new Uint8Array(Buffer.from(sealed, "base64")), keys);
      expect(got && bytesEqual(got, parts[n]!)).toBe(true);
    }
    expect(await tap(6)).toMatchObject({ status: 409, body: { code: "SamplesUsed" } });
    expect((await tap(11)).status).toBe(200);

    const later = desk();
    await later.load();
    expect(await later.view(1052, LINK)).toMatchObject([{ compared: true, samples: { left: 0, opened: [{ n: 7 }, { n: 0 }, { n: 3 }, { n: 11 }, { n: 5 }] } }]);
  });

  it("refuses squares that were cut from another picture than the locked one", async () => {
    const [mine, nicer] = [await picture(20), await picture(200)];
    await expect(desk().accept(1052, 0, await pack(mine.file, nicer.parts))).rejects.toMatchObject({ status: 422, message: expect.stringContaining("was not cut from the locked file") });
    await expect(desk().accept(1052, 0, await pack(mine.file, mine.parts.map((p, n) => (n === 5 ? nicer.parts[5]! : p))))).rejects.toThrow("square 6");
    await expect(desk().accept(1052, 0, await pack(FILE, mine.parts))).rejects.toThrow("the file is none");
    // The same picture out of focus, and a file with fewer pixels than its squares.
    const blurred = new Uint8Array(await sharp(mine.file).blur(6).png().toBuffer());
    await expect(desk().accept(1052, 0, await pack(blurred, mine.parts))).rejects.toMatchObject({ status: 422 });
    const small = new Uint8Array(await sharp(mine.file).resize(200).png().toBuffer());
    await expect(desk().accept(1052, 0, await pack(small, mine.parts))).rejects.toThrow("fewer than its squares promise");
    await expect(desk().accept(1052, 0, await pack(mine.file, mine.parts))).resolves.toBeTruthy();
  });
});

describe("the demo studio's delivery", () => {
  it("is the same on every server, open to everyone, locked until paid, and other for every invoice", async () => {
    const work = () => new DemoWork(Uint8Array.of(1, 2, 3), ESCROW);
    const [one, two] = await Promise.all([work().parcel(1052, 0, "first"), work().parcel(1052, 0, "first")]);
    expect(await parcelHash(one.slip)).toBe(await parcelHash(two.slip));
    expect((await work().parcel(1053, 0, "first")).keyHex).not.toBe(one.keyHex);
    await commit(one);
    const d = desk({ demo: work() });
    expect(await d.view(1052, undefined)).toMatchObject([{ milestone: 0, locked: false, compared: true, slip: { name: "north-quay-first-version.png" }, samples: { opened: [], left: 5 } }]);
    expect((await d.openSample(1052, 0, 9, undefined)).opened).toMatchObject([{ n: 9 }]);
    expect((await d.view(1052, undefined))[0]).toMatchObject({ samples: { opened: [{ n: 9 }], left: 4 } });
    expect(await d.keyFor(1052, 0, review)).toBe(one.keyHex);
    expect(await d.key(1052, 0, undefined)).toEqual({ keyHex: null, waitsFor: "approval" });
    review.key_hash = "22".repeat(32);
    expect(await d.view(1052, undefined)).toEqual([]);
  });

  it("has valid squares in its v3 broken file, and catches the spoiled piece inside the squares", async () => {
    const work = new DemoWork(Uint8Array.of(1, 2, 3), ESCROW);
    const bad = await work.parcel(1052, 0, "spoiled");
    expect(bad.slip.v).toBe(3);
    await commit(bad);
    const d = desk({ demo: work });
    const [v] = await d.view(1052, undefined);
    expect(v).toMatchObject({ compared: null, slip: { keyAt: "studio", v: 3 } });
    const { opened } = await d.openSample(1052, 0, 20, undefined);
    expect(openSample(bad.slip, bad.leaves, 20, new Uint8Array(Buffer.from(opened[0]!.sealed, "base64")), opened[0]!.keys)).not.toBeNull();
    const totalPieces = bad.slip.samples!.sizes.reduce((n, b) => n + Math.ceil(b / 4096), 0);
    const piece = (await d.badPiece(1052, 0, { ...review, file_key: bad.keyHex }))!.piece;
    expect(piece).toBeGreaterThanOrEqual(0);
    expect(piece).toBeLessThan(totalPieces);

    // Legacy v2 demo deliveries remain openable and match the old layout.
    const legacy = await work.parcel(1052, 0, "spoiled", 2);
    expect(legacy.slip.v).toBe(2);
    await commit(legacy);
    const legacyPiece = (await d.badPiece(1052, 0, { ...review, file_key: legacy.keyHex }))!.piece;
    expect(legacyPiece).toBeGreaterThan(legacy.slip.samples!.sizes.reduce((n, b) => n + Math.ceil(b / 4096), 0));
  });
});

describe("v3 picture deliveries and edge formats", () => {
  it("refuses v2 picture deliveries when only the studio holds the key", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="#123456"/></svg>`;
    const file = new Uint8Array(await sharp(Buffer.from(svg)).png().toBuffer());
    const grid = { cols: 2, rows: 1, width: 40, height: 30 };
    const parts = await Promise.all(
      [0, 1].map(async (n) => {
        const { x, y, w, h } = squareBox(grid, n);
        return new Uint8Array(await sharp(file).extract({ left: x, top: y, width: w, height: h }).png().toBuffer());
      }),
    );
    const blindV2 = await makeParcel({
      escrow: ESCROW, invoice: 1052, milestone: 0, name: "logo.png", type: "image/png", file,
      samples: { grid, type: "image/png", labels: ["", ""], parts }, keyAt: "studio", v: 2, linkSecret: LINK,
    });
    await expect(desk().accept(1052, 0, await commit(blindV2))).rejects.toMatchObject({ status: 422 });
  });

  it("handles transparent PNG, solid PNG, tiny PNG, CMYK JPEG, and EXIF-rotated JPEG as v3 squares", async () => {
    const cases: [string, Buffer][] = [
      ["transparent.png", await sharp({ create: { width: 48, height: 32, channels: 4, background: { r: 10, g: 120, b: 220, alpha: 0.4 } } }).png().toBuffer()],
      ["solid.png", await sharp({ create: { width: 40, height: 40, channels: 4, background: { r: 240, g: 240, b: 240, alpha: 1 } } }).png().toBuffer()],
      ["small.png", await sharp({ create: { width: 10, height: 8, channels: 4, background: { r: 80, g: 20, b: 190, alpha: 1 } } }).png().toBuffer()],
      ["cmyk.jpg", await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 200, g: 50, b: 30 } } }).toColorspace("cmyk").jpeg({ quality: 90 }).toBuffer()],
      ["exif-rot.jpg", await sharp({ create: { width: 60, height: 30, channels: 3, background: { r: 30, g: 160, b: 70 } } }).withMetadata({ orientation: 6 }).jpeg({ quality: 90 }).toBuffer()],
    ];
    for (const [name, buf] of cases) {
      const { data, info } = await sharp(buf).rotate().toColorspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const cut = cutPngGrid(info.width, info.height, new Uint8Array(data))!;
      expect(cut, name).not.toBeNull();
      if (name === "exif-rot.jpg") expect({ w: info.width, h: info.height }).toEqual({ w: 30, h: 60 });
      const p = await makeParcel({
        escrow: ESCROW, invoice: 1052, milestone: 0, name: name.replace(/\.[^.]+$/, ".png"), type: "image/png",
        file: new Uint8Array(), samples: cut, keyAt: "studio", linkSecret: LINK,
      });
      const d = desk();
      await d.accept(1052, 0, await commit(p));
      const opened = await openParcel(p.slip, p.leaves, p.sealed, p.keyHex);
      expect(opened.bad).toBeNull();
      if (opened.bad === null) {
        const dec = decodePng(opened.file);
        expect({ w: dec.width, h: dec.height }).toEqual({ w: info.width, h: info.height });
        expect(bytesEqual(dec.rgba, new Uint8Array(data))).toBe(true);
      }
    }
  });
});
