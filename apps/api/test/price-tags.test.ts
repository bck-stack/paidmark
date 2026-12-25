import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair, STELLAR_TESTNET as TESTNET, priceTagHash, signPriceTag, tagLinkSecret, type PriceTag } from "@paidmark/sdk";
import { createApp } from "../src/app.js";
import { C, G, TX_HASH, listen, makeService, postJson, rawGet, tx } from "./helpers.js";

const seller = Keypair.random();
const terms = { networkPassphrase: TESTNET.networkPassphrase, escrow: C, payTo: G, name: "Brand sheet no. 7", currency: "EUR", amount: "2", pay: "USDC", notify: null, until: null } as const;
let server: Server | undefined;
afterEach(() => void server?.close());

async function shop(overrides: Parameters<typeof makeService>[0] = {}) {
  const createInvoice = vi.fn(async (_input: Record<string, unknown>) => ({ invoiceId: 1026, muxedAddress: "WAAA", txHash: TX_HASH, tx, quote: {} as never, cancelCode: "c".repeat(32) }));
  const l = await listen(createApp(makeService({ createInvoice: createInvoice as never, ...overrides })));
  server = l.server;
  return { createInvoice, base: l.base, buy: (tag: unknown) => postJson(l.base, "/api/price-tags/buy", tag) };
}

describe("buying by a price the seller signed", () => {
  it("writes the invoice with the seller's terms, and gives the buyer no way to change or cancel it", async () => {
    const s = await shop();
    const tag = await signPriceTag(terms, seller);
    const r = await s.buy(tag);
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(await r.json()).toEqual({ invoiceId: 1026, linkSecret: await tagLinkSecret(tag, 1026), txHash: TX_HASH });
    expect(s.createInvoice.mock.calls[0]![0]).toMatchObject({ reference: tag.name, currency: "EUR", amount: "2", pay: "USDC", splits: [{ recipient: G, bps: 10_000 }], milestones: [{ label: tag.name, bps: 10_000 }], documentHash: await priceTagHash(tag) });
  });

  it.each<[string, (t: PriceTag) => Partial<PriceTag>]>([
    ["a lower price", () => ({ amount: "0.01" })],
    ["another account that is paid", () => ({ payTo: Keypair.random().publicKey() })],
    ["another contract", () => ({ escrow: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA" })],
    ["somebody else as the seller", () => ({ seller: Keypair.random().publicKey() })],
  ])("refuses %s", async (_what, change) => {
    const s = await shop();
    const tag = await signPriceTag(terms, seller);
    const r = await s.buy({ ...tag, ...change(tag) });
    expect(r.status).toBe(422);
    expect(await r.json()).toMatchObject({ code: "PriceTagRefused" });
    expect(s.createInvoice).not.toHaveBeenCalled();
  });

  it("refuses a price that has run out, and a form that is no price tag", async () => {
    const s = await shop();
    expect((await s.buy(await signPriceTag({ ...terms, until: 1_700_000_000 }, seller))).status).toBe(422);
    expect((await s.buy({ name: "x", amount: "1" })).status).toBe(400);
  });

  it("hands out the demo studio's tag to any website", async () => {
    const tag = await signPriceTag(terms, seller);
    const s = await shop({ demoPriceTag: async () => tag });
    const r = await fetch(`${s.base}/api/demo/price-tag`);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(await r.json()).toEqual(JSON.parse(JSON.stringify(tag)));
  });
});

describe("the books in pages", () => {
  it("reads one page after an invoice, and at most 200 at a time", async () => {
    const booksPage = vi.fn(async () => ({ entries: [], next: 1200 }));
    const s = await shop({ booksPage });
    expect(await (await fetch(`${s.base}/api/books?after=1100&limit=100`)).json()).toEqual({ entries: [], next: 1200 });
    await fetch(`${s.base}/api/books`);
    expect(booksPage.mock.calls).toEqual([[1100, 100], [0, 100]]);
    expect((await fetch(`${s.base}/api/books?limit=201`)).status).toBe(400);
  });
});

describe("the files of the income prover", () => {
  it("travel packed, are kept for good under the address of their content, and still reach a browser without Brotli", async () => {
    const dist = mkdtempSync(join(tmpdir(), "paidmark-dist-"));
    try {
      const body = "x".repeat(5_000);
      mkdirSync(join(dist, "zk"));
      writeFileSync(join(dist, "index.html"), "<html></html>");
      writeFileSync(join(dist, "zk", "income.zkey"), body);
      mkdirSync(join(dist, "assets"));
      writeFileSync(join(dist, "assets", "index-abc.js"), body);
      writeFileSync(join(dist, "zk", "income.zkey.br"), brotliCompressSync(body));
      const l = await listen(createApp(makeService(), { webDist: dist }));
      server = l.server;
      const packed = await rawGet(l.port, "/zk/income.zkey?v=abc", { "accept-encoding": "br" });
      expect(packed.headers).toMatchObject({ "content-encoding": "br", "cache-control": "public, max-age=31536000, immutable", vary: expect.stringContaining("Accept-Encoding") });
      expect(Number(packed.headers["content-length"])).toBeLessThan(100);
      const plain = await rawGet(l.port, "/zk/income.zkey", { "accept-encoding": "gzip" });
      expect(plain.headers["content-encoding"]).toBeUndefined();
      expect(plain.headers["cache-control"]).toBe("public, max-age=3600");
      expect(plain.body).toBe(body);
      // Built files too; the page that names them is asked for every time.
      expect((await rawGet(l.port, "/assets/index-abc.js", {})).headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect((await rawGet(l.port, "/", {})).headers["cache-control"]).toBe("no-cache");
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  });
});
