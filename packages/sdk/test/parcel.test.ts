import { describe, expect, it } from "vitest";
import {
  PARCEL_MAX_FILE_BYTES, PARCEL_PIECE_BYTES, brokenPiece, bytesToHex, checkParcel, hexToBytes, makeParcel, openParcel, openSample, packParcel, parcelHash, pieceSpans, piecesRoot,
  sampleKeys, samplePieces, sha256HexOf, slipProblem, squareBox, unpackParcel, type OnLedger, type Parcel,
} from "../src/index.js";

const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const picture = Uint8Array.from({ length: 5 * PARCEL_PIECE_BYTES + 100 }, (_, i) => i % 251);
const make = (over: Partial<Parameters<typeof makeParcel>[0]> = {}) =>
  makeParcel({
    escrow: "CESCROW",
    invoice: 1052,
    milestone: 0,
    name: "logo.svg",
    type: "image/svg+xml",
    file: bytes("<svg>the finished logo</svg>"),
    preview: { bytes: bytes("small marked picture"), type: "image/webp" },
    linkSecret: "secret-in-the-link",
    ...over,
  });
const ledger = async (p: Parcel): Promise<OnLedger> => ({ fileHash: await parcelHash(p.slip), keyHash: p.slip.key, piecesRoot: p.slip.pieces });
const problem = async (p: Parcel, l: OnLedger) => (await checkParcel(p, l)).problem;
const samples = { grid: null, type: "text/plain", labels: ["Page 1", "Page 2"], parts: [bytes("first".repeat(1000)), bytes("second page")] };

describe("parcel", () => {
  it("opens to the same file after a trip through one upload", async () => {
    const p = await make();
    const back = unpackParcel(packParcel(p));
    const checked = await checkParcel(back, await ledger(p));
    expect(checked.problem).toBeNull();
    expect(checked.problem === null && text(checked.opened!.file)).toBe("<svg>the finished logo</svg>");
    expect(text(back.sealed)).not.toContain("finished logo");
  });

  it("seals the way the contract opens", async () => {
    // contracts/paidmark-escrow/src/test/delivery.rs checks the same root.
    const p = await make({ file: picture, preview: null, keyHex: "4d".repeat(32) });
    expect(p.slip.pieces).toBe("be336f9c05b993481dbcf4b418d000df6495caa469785b2db81e81cf3a2f4847");
    expect(await sha256HexOf(p.sealed.subarray(5 * PARCEL_PIECE_BYTES))).toBe("c640f62e82cbcf66e66c2d35f771e42991eeed80166c8a102e7e5fbee8b0aaf0");
  });

  it("gives the same delivery again for the same file and key, and another one for a new key", async () => {
    const p = await make();
    expect(await parcelHash((await make({ keyHex: p.keyHex })).slip)).toBe(await parcelHash(p.slip));
    expect(await parcelHash((await make()).slip)).not.toBe(await parcelHash(p.slip));
  });

  it("finds a contractor who delivers something else than the slip says", async () => {
    const p = await make();
    const l = await ledger(p);
    const other = await make({ file: bytes("<svg>an empty page.....</svg>") });
    const cases: [string, Parcel][] = [
      ["not the delivery whose hash is on the ledger", other],
      ["the preview is not", { ...p, preview: bytes("a nicer picture") }],
      ["a sealed piece is not", { ...p, sealed: p.sealed.map((b, i) => (i === 20 ? b ^ 1 : b)) }],
      ["the list of pieces is not", { ...p, leaves: p.leaves.map((b, i) => (i === 40 ? b ^ 1 : b)) }],
      ["wrong length", { ...p, leaves: p.leaves.slice(1) }],
      ["wrong size", { ...p, sealed: p.sealed.slice(1) }],
      ["the key is not", { ...p, keyHex: other.keyHex }],
      ["the key is not", { ...p, keyHex: null }],
    ];
    for (const [reason, parcel] of cases) expect(await problem(parcel, l)).toContain(reason);
    expect(await problem(p, { ...l, keyHash: other.slip.key })).toContain("another key");
    expect(await problem(p, { ...l, piecesRoot: other.slip.pieces })).toContain("other pieces");
    // The slip itself can lie: its hash is right, but the file has another one.
    const lie = { ...p, slip: { ...p.slip, file: other.slip.file } };
    expect(await problem(lie, await ledger(lie))).toBe("the file inside is not the one on the slip");
  });

  it("proves one spoiled piece out of many, and nothing about a sound file", async () => {
    const sound = await make({ file: picture });
    const good = await openParcel(sound.slip, sound.leaves, sound.sealed, sound.keyHex);
    expect(good.bad === null && good.file).toEqual(picture);
    const p = await make({ file: picture, spoil: 3 });
    const l = await ledger(p);
    // Before the key is out every piece looks right.
    expect(await brokenPiece(p.slip, p.leaves, p.sealed)).toBeNull();
    expect(await problem(p, l)).toContain("piece 4 does not open");
    const seen: number[] = [];
    const { bad } = await openParcel(p.slip, p.leaves, p.sealed, p.keyHex, (done) => seen.push(done));
    expect(bad).toMatchObject({ piece: 3 });
    expect(bad!.sealed).toHaveLength(PARCEL_PIECE_BYTES);
    expect(bad!.path).toHaveLength(3);
    // The path leads from the leaf to the root on the ledger.
    const sha = async (...parts: Uint8Array[]) => hexToBytes(await sha256HexOf(Uint8Array.from(parts.flatMap((x) => [...x]))));
    let node = await sha(Uint8Array.of(0, 0, 0, 0, 3), await sha(bad!.sealed), bad!.plainHash);
    for (const [up, beside] of bad!.path.entries()) node = (3 >> up) & 1 ? await sha(Uint8Array.of(1), beside, node) : await sha(Uint8Array.of(1), node, beside);
    expect(bytesToHex(node)).toBe(p.slip.pieces);
  });

  it("opens one sample and keeps the rest shut", async () => {
    const p = await make({ samples });
    const l = await ledger(p);
    const checked = await checkParcel(unpackParcel(packParcel(p)), l);
    expect(checked.problem === null && checked.opened!.samples.map(text)).toEqual(["first".repeat(1000), "second page"]);
    // Every sample starts with a piece of its own.
    expect(pieceSpans(p.slip).map((s) => s.to - s.from)).toEqual([4096, 904, 11, 28]);
    const at = samplePieces(p.slip, 0);
    const keys = sampleKeys(p.slip, p.keyHex, 0);
    const part = p.sealed.slice(at.from, at.to);
    expect(text(openSample(p.slip, p.leaves, 0, part, keys)!)).toBe("first".repeat(1000));
    expect(keys).toHaveLength(2);
    // The keys of the first sample do not open the second one.
    const next = samplePieces(p.slip, 1);
    expect(openSample(p.slip, p.leaves, 1, p.sealed.slice(next.from, next.to), keys.slice(0, 1))).toBeNull();
    expect(openSample(p.slip, p.leaves, 0, part.map((b, i) => (i === 4999 ? b ^ 1 : b)), keys)).toBeNull();
    expect(openSample(p.slip, p.leaves, 0, part, [])).toBeNull();
    expect(() => samplePieces(p.slip, 2)).toThrow("no such sample");
  });

  it("never sends the key of a studio that keeps it", async () => {
    const p = await make({ keyAt: "studio" });
    const packed = packParcel(p);
    expect(text(packed)).not.toContain(p.keyHex);
    const back = unpackParcel(packed);
    expect(await checkParcel(back, await ledger(p))).toEqual({ problem: null, opened: null });
    expect(await problem(p, await ledger(p))).toContain("only the studio has the key");
  });

  it("refuses slips with other fields, and files that are empty or too large", async () => {
    const { slip } = await make({ samples });
    expect(slipProblem(slip)).toBeNull();
    expect(slipProblem({ ...slip, v: 1 })).toContain("unknown version");
    expect(slipProblem({ ...slip, extra: 1 })).toContain("extra fields");
    expect(slipProblem({ ...slip, previewType: "text/html" })).toContain("wrong preview");
    expect(slipProblem({ ...slip, key: "short" })).toContain("wrong hash");
    expect(slipProblem({ ...slip, keyAt: "nobody" })).toContain("wrong field");
    expect(slipProblem(null)).toContain("unknown version");
    for (const wrong of [{ sizes: [1] }, { type: "text/html" }, { labels: ["a", 2] }, { sizes: [0, 1] }, { grid: { cols: 2, rows: 1, width: 5, height: 3 } }]) {
      expect(slipProblem({ ...slip, samples: { ...slip.samples, ...wrong } })).toContain("wrong samples");
    }
    await expect(make({ file: new Uint8Array() })).rejects.toThrow("empty");
    await expect(make({ file: new Uint8Array(PARCEL_MAX_FILE_BYTES + 1) })).rejects.toThrow("up to 8 MB");
    expect((await make({ preview: null })).slip).toMatchObject({ preview: null, previewType: null, samples: null });
  });

  it("fixes every square of a picture before the client chooses", async () => {
    const grid = { cols: 2, rows: 1, width: 5, height: 3 };
    const p = await make({ samples: { grid, type: "image/webp", labels: ["", ""], parts: [bytes("left"), bytes("right half")] } });
    expect(slipProblem(p.slip)).toBeNull();
    expect(slipProblem({ ...p.slip, samples: { ...p.slip.samples!, grid: { ...grid, cols: 3 } } })).toContain("wrong samples");
    // The squares cover the picture without a gap, also when it does not divide evenly.
    expect([0, 1].map((n) => squareBox(grid, n))).toEqual([{ x: 0, y: 0, w: 3, h: 3 }, { x: 3, y: 0, w: 2, h: 3 }]);
  });

  it("refuses an upload that is no delivery", () => {
    for (const body of [new Uint8Array(), new Uint8Array(3), new Uint8Array(20), Uint8Array.of(0, 0, 0, 2, 123, 125)]) expect(() => unpackParcel(body)).toThrow("not a delivery");
    expect(piecesRoot(new Uint8Array(64))).toHaveLength(64);
  });
});
