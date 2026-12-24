import { describe, expect, it } from "vitest";
import { PARCEL_MAX_FILE_BYTES, makeParcel, openSealed, packParcel, parcelHash, parcelProblem, slipProblem, squareBox, unpackParcel, type Parcel } from "../src/parcel.js";

const bytes = (s: string) => new TextEncoder().encode(s);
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

describe("parcel", () => {
  it("opens to the same file after a trip through one upload", async () => {
    const p = await make();
    const back = unpackParcel(packParcel(p));
    expect(await parcelProblem(back, await parcelHash(p.slip))).toBeNull();
    expect(new TextDecoder().decode(await openSealed(back.sealed, back.keyHex))).toBe("<svg>the finished logo</svg>");
    expect(new TextDecoder().decode(back.sealed)).not.toContain("finished logo");
  });

  it("gives the same delivery again for the same file and key, and another one for a new key", async () => {
    const p = await make();
    const again = await make({ keyHex: p.keyHex });
    expect(await parcelHash(again.slip)).toBe(await parcelHash(p.slip));
    expect(await parcelHash((await make()).slip)).not.toBe(await parcelHash(p.slip));
  });

  it("finds a contractor who delivers something else than the slip says", async () => {
    const p = await make();
    const onLedger = await parcelHash(p.slip);
    const other = await make({ file: bytes("<svg>an empty page........</svg>") });
    const cases: [string, Parcel][] = [
      ["not the delivery whose hash is on the ledger", other],
      ["the preview is not", { ...p, preview: bytes("a nicer picture") }],
      ["the sealed file is not", { ...p, sealed: p.sealed.map((b, i) => (i === 20 ? b ^ 1 : b)) }],
      ["wrong size", { ...p, sealed: p.sealed.slice(1) }],
      ["the key is not", { ...p, keyHex: other.keyHex }],
    ];
    for (const [reason, parcel] of cases) expect(await parcelProblem(parcel, onLedger)).toContain(reason);
    // The slip itself can lie: its hash is right, but its key does not open its file.
    const lie = { ...p, keyHex: other.keyHex, slip: { ...p.slip, key: other.slip.key } };
    expect(await parcelProblem(lie, await parcelHash(lie.slip))).toBe("the key does not open the sealed file");
    const swapped = { ...p, slip: { ...p.slip, file: other.slip.file } };
    expect(await parcelProblem(swapped, await parcelHash(swapped.slip))).toBe("the file inside is not the one on the slip");
  });

  it("refuses slips with other fields, and files that are empty or too large", async () => {
    const { slip } = await make();
    expect(slipProblem(slip)).toBeNull();
    expect(slipProblem({ ...slip, extra: 1 })).toContain("extra fields");
    expect(slipProblem({ ...slip, previewType: "text/html" })).toContain("wrong preview");
    expect(slipProblem({ ...slip, key: "short" })).toContain("wrong hash");
    expect(slipProblem(null)).toContain("unknown version");
    await expect(make({ file: new Uint8Array() })).rejects.toThrow("empty");
    await expect(make({ file: new Uint8Array(PARCEL_MAX_FILE_BYTES + 1) })).rejects.toThrow("up to 8 MB");
    expect((await make({ preview: null })).slip).toMatchObject({ preview: null, previewType: null });
  });

  it("fixes every square of a picture before the client chooses", async () => {
    const grid = { cols: 2, rows: 1, width: 5, height: 3, type: "image/webp" };
    const p = await make({ squares: { ...grid, parts: [bytes("left"), bytes("right half")] } });
    const back = unpackParcel(packParcel(p));
    const onLedger = await parcelHash(p.slip);
    expect(back.squares.map((s) => new TextDecoder().decode(s))).toEqual(["left", "right half"]);
    expect(await parcelProblem(back, onLedger)).toBeNull();
    expect(await parcelProblem({ ...back, squares: [bytes("left"), bytes("nicer half")] }, onLedger)).toContain("the squares are not");
    expect(await parcelProblem({ ...back, squares: [bytes("left")] }, onLedger)).toContain("the squares are not");
    const moved = { ...p.slip, squares: { ...p.slip.squares!, hashes: [...p.slip.squares!.hashes].reverse() } };
    expect(await parcelHash(moved)).not.toBe(onLedger);
    expect(slipProblem({ ...p.slip, squares: { ...p.slip.squares!, cols: 3 } })).toContain("wrong squares");
    expect(slipProblem({ ...p.slip, squares: "none" })).toContain("wrong squares");
    // The squares cover the picture without a gap, also when it does not divide evenly.
    expect([0, 1].map((n) => squareBox(grid, n))).toEqual([{ x: 0, y: 0, w: 3, h: 3 }, { x: 3, y: 0, w: 2, h: 3 }]);
  });

  it("does not read past the end of a broken upload", () => {
    expect(() => unpackParcel(new Uint8Array(3))).toThrow("not a delivery");
    expect(() => unpackParcel(Uint8Array.of(255, 255, 255, 255, 1))).toThrow("not a delivery");
    const head = bytes(JSON.stringify({ slip: {}, keyHex: "00", previewBytes: 99 }));
    expect(() => unpackParcel(Uint8Array.of(0, 0, 0, head.length, ...head))).toThrow("not a delivery");
  });
});
