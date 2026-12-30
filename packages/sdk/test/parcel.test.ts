import { strToU8, unzipSync, zipSync, zlibSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  PARCEL_MAX_FILE_BYTES, PARCEL_PIECE_BYTES, assemblePng, assembleWav, assembleZip, brokenPiece, bytesEqual, bytesToHex, checkParcel, concatBytes, cutFile, cutPng, cutPngGrid, cutWav, decodePng, detectionChance, encodePng, hexToBytes, makeParcel, openParcel, openSample, packParcel, parcelHash, pieceProof, partProblem, pieceSpans, piecesRoot,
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
    // The same proof can be made for a sound piece, so a contract has to look for itself.
    expect(pieceProof(p, 3)).toEqual(bad);
    expect(pieceProof(p, 2).path).toHaveLength(3);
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

/** A PNG chunk with a right checksum. */
function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  let c = 0xffffffff;
  for (const b of out.subarray(4, 8 + data.length)) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  v.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0);
  return out;
}

describe("a dishonest studio with v3 parts", () => {
  const [width, height] = [120, 80];
  const rgba = new Uint8Array(width * height * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 7) & 0xff));
  const cut = cutPngGrid(width, height, rgba)!;
  const box = squareBox(cut.grid, 0);
  const deliver = (parts: Uint8Array[], keyAt: "server" | "studio" = "studio") => makeParcel({ escrow: "C1", invoice: 1, milestone: 0, name: "a.png", type: "image/png", file: new Uint8Array([1]), linkSecret: "x", samples: { ...cut, parts }, keyAt });

  it("shows no square that a browser would draw differently from what is delivered", async () => {
    const { slip } = await deliver(cut.parts);
    expect(partProblem(slip, 0, cut.parts[0]!)).toBeNull();
    const square = cut.parts[0]!;
    const [head, rest] = [square.subarray(0, 33), square.subarray(33)];
    // An animation shows other pixels, a gamma value or a colour profile other colours.
    for (const extra of [pngChunk("acTL", new Uint8Array([0, 0, 0, 1, 0, 0, 0, 0])), pngChunk("gAMA", new Uint8Array([0, 0, 1, 0])), pngChunk("iCCP", new Uint8Array([97, 0, 0, 1]))]) {
      expect(decodePng(concatBytes(head, extra, rest)).width).toBe(box.w);
      expect(partProblem(slip, 0, concatBytes(head, extra, rest))).toMatch(/not a plain picture/);
    }
    expect(partProblem(slip, 0, concatBytes(square, new Uint8Array(9)))).toMatch(/not a plain picture/);
    expect(partProblem(slip, 0, encodePng(box.w + 1, box.h, new Uint8Array((box.w + 1) * box.h * 4)))).toMatch(/promised size/);
    expect(partProblem(slip, 0, new TextEncoder().encode("no picture at all, only words"))).toMatch(/not a plain picture/);
  });

  it("stops at a square that unpacks to more than its size, before the memory is full", () => {
    const bomb = concatBytes(cut.parts[0]!.subarray(0, 33), pngChunk("IDAT", zlibSync(new Uint8Array(50_000_000), { level: 9 })), pngChunk("IEND", new Uint8Array()));
    expect(bomb.length).toBeLessThan(60_000);
    expect(() => decodePng(bomb)).toThrow(/longer than its header/);
  });

  it("is refused at the upload when one square of many is no plain square", async () => {
    const parts = cut.parts.slice();
    const parcel = await deliver(parts, "server");
    const ledger = { fileHash: await parcelHash(parcel.slip), keyHash: parcel.slip.key, piecesRoot: parcel.slip.pieces };
    expect((await checkParcel(parcel, ledger)).problem).toBeNull();
    const [a, b] = [parts[5]!, concatBytes(parts[5]!.subarray(0, 33), pngChunk("gAMA", new Uint8Array([0, 0, 1, 0])), parts[5]!.subarray(33))];
    const odd = await sealedParts(parcel, parts.map((p) => (p === a ? b : p)));
    expect((await checkParcel(odd.parcel, odd.ledger)).problem).toBe("square 6 is not a plain picture of the promised size");
  });

  it("leaves whoever paid with every part, even when the parts make no file", async () => {
    const parcel = await deliver(cut.parts);
    const odd = await sealedParts(parcel, cut.parts.map((p, n) => (n === 3 ? new TextEncoder().encode("not a square") : p)));
    const o = await openParcel(odd.parcel.slip, odd.parcel.leaves, odd.parcel.sealed, parcel.keyHex);
    if (o.bad) throw new Error("every piece is as sealed");
    expect(o.loose).toBe(true);
    const files = unzipSync(o.file);
    expect(Object.keys(files)).toHaveLength(cut.parts.length);
    expect(new TextDecoder().decode(files["part-04.png"])).toBe("not a square");
  });
});

/** What a studio gets that seals other parts than its page would let it. */
async function sealedParts(from: Parcel & { keyHex: string }, parts: Uint8Array[]) {
  const text = await makeParcel({ escrow: "C1", invoice: 1, milestone: 0, name: "a.png", type: "image/png", file: new Uint8Array([1]), linkSecret: "x", samples: { grid: null, type: "text/plain", labels: parts.map(() => ""), parts, whole: true }, keyAt: from.slip.keyAt, keyHex: from.keyHex });
  const slip = { ...text.slip, type: "image/png", samples: { ...text.slip.samples!, grid: from.slip.samples!.grid, type: "image/png" } };
  return { parcel: { ...text, slip, keyHex: slip.keyAt === "server" ? from.keyHex : null } as Parcel, ledger: { fileHash: await parcelHash(slip), keyHash: slip.key, piecesRoot: slip.pieces } };
}

describe("v3 self-contained deliveries", () => {
  const rgbaImage = (w: number, h: number, fn: (x: number, y: number) => [number, number, number, number]) => {
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const [r, g, b, a] = fn(x, y);
        const i = (y * w + x) * 4;
        rgba[i] = r;
        rgba[i + 1] = g;
        rgba[i + 2] = b;
        rgba[i + 3] = a;
      }
    }
    return rgba;
  };

  it("cannot carry a separate blank file alongside picture squares in blind mode", async () => {
    const rgba = rgbaImage(40, 25, (x, y) => [x * 6, y * 10, (x + y) * 3, x < 10 ? 0 : 255]);
    const cut = cutPngGrid(40, 25, rgba)!;
    const blank = encodePng(40, 25, new Uint8Array(40 * 25 * 4));
    const p = await makeParcel({
      escrow: "CESCROW",
      invoice: 1052,
      milestone: 0,
      name: "logo.png",
      type: "image/png",
      file: blank,
      samples: cut,
      keyAt: "studio",
      linkSecret: "secret-in-the-link",
    });
    expect(p.slip.v).toBe(3);
    // Sealed bytes cover only the squares; there is no separate file section.
    expect(p.sealed.length).toBe(p.slip.samples!.sizes.reduce((a, b) => a + b, 0));
    // Appending a separate file breaks size verification.
    const smuggled = { ...p, sealed: Uint8Array.from([...p.sealed, ...blank]) };
    expect(await problem(smuggled, await ledger(p))).toContain("wrong size");
    // Opening reassembles the exact transparent PNG from the squares alone, never the blank file.
    const opened = await openParcel(p.slip, p.leaves, p.sealed, p.keyHex);
    expect(opened.bad).toBeNull();
    if (opened.bad === null) {
      expect(await sha256HexOf(opened.file)).toBe(p.slip.file);
      expect(bytesEqual(opened.file, blank)).toBe(false);
      expect(bytesEqual(opened.file, assemblePng(cut.grid!, cut.parts))).toBe(true);
      const dec = decodePng(opened.file);
      expect({ width: dec.width, height: dec.height }).toEqual({ width: 40, height: 25 });
      expect(bytesEqual(dec.rgba, rgba)).toBe(true);
    }
  });

  it("handles transparent, solid-colour, and small pictures deterministically", async () => {
    const solid = rgbaImage(20, 15, () => [12, 34, 56, 255]);
    const small = rgbaImage(8, 6, (x, y) => [x * 30, y * 40, 200, 128]);
    for (const [w, h, rgba] of [[20, 15, solid], [8, 6, small]] as const) {
      const cut = cutPngGrid(w, h, rgba)!;
      const a = assemblePng(cut.grid!, cut.parts);
      const b = assemblePng(cut.grid!, cut.parts);
      expect(bytesEqual(a, b)).toBe(true);
      const dec = decodePng(a);
      expect(bytesEqual(dec.rgba, rgba)).toBe(true);
    }
  });

  it("reassembles plain text and source code byte for byte, including BOM and CRLF", async () => {
    const raw = Uint8Array.from([0xef, 0xbb, 0xbf, ...bytes(Array.from({ length: 120 }, (_, i) => `const line${i} = "value ${i}";\r\n`).join(""))]);
    const cut = cutFile(raw, "app.ts")!;
    expect(cut.whole).toBe(true);
    const p = await makeParcel({ escrow: "CESCROW", invoice: 1052, milestone: 0, name: "app.ts", type: "text/plain", file: raw, samples: cut, keyAt: "studio", linkSecret: "secret-in-the-link" });
    expect(p.slip.v).toBe(3);
    expect(p.sealed.length).toBe(raw.length);
    const opened = await openParcel(p.slip, p.leaves, p.sealed, p.keyHex);
    expect(opened.bad === null && bytesEqual(opened.file, raw)).toBe(true);
  });

  it("computes the chance of catching bad squares in five picks", () => {
    // 1 - C(40-k, 5) / C(40, 5)
    expect(detectionChance(40, 0, 5)).toBe(0);
    expect(detectionChance(40, 1, 5)).toBeCloseTo(1 - (35 / 40), 10);
    expect(detectionChance(40, 5, 5)).toBeCloseTo(1 - (35 * 34 * 33 * 32 * 31) / (40 * 39 * 38 * 37 * 36), 10);
    expect(detectionChance(40, 20, 5)).toBeCloseTo(1 - (20 * 19 * 18 * 17 * 16) / (40 * 39 * 38 * 37 * 36), 10);
    expect(detectionChance(40, 36, 5)).toBe(1);
    expect(detectionChance(40, 40, 5)).toBe(1);
  });

  it("cannot pair clean ZIP samples with a broken archive in blind mode and restores every inner file byte for byte", async () => {
    const originalFiles = {
      "README.md": strToU8("# Project deliverables\nComplete source and assets.\n"),
      "src/index.ts": strToU8("export const answer = 42;\n"),
      "assets/icon.bin": Uint8Array.from({ length: 512 }, (_, i) => (i * 19 + 7) & 0xff),
      "docs/spec.txt": strToU8("Line A\nLine B\nLine C\n"),
    };
    const originalZip = zipSync(originalFiles);
    const brokenZip = zipSync({ "empty.txt": strToU8("") });
    const cut = cutFile(originalZip, "deliverable.zip")!;
    expect(cut.whole).toBe(true);
    expect(cut.type).toBe("application/octet-stream");

    // Even if a dishonest studio passes `brokenZip` as `file`, v3 ignores it and seals only the inner files.
    const p = await makeParcel({
      escrow: "CESCROW",
      invoice: 1052,
      milestone: 0,
      name: "deliverable.zip",
      type: "application/zip",
      file: brokenZip,
      samples: cut,
      keyAt: "studio",
      linkSecret: "secret-in-the-link",
    });
    expect(p.slip.v).toBe(3);
    expect(p.slip.type).toBe("application/zip");
    expect(p.sealed.length).toBe(p.slip.samples!.sizes.reduce((a, b) => a + b, 0));

    // Smuggling a separate broken archive after the sample parts fails size verification.
    const smuggled = { ...p, sealed: Uint8Array.from([...p.sealed, ...brokenZip]) };
    expect(await problem(smuggled, await ledger(p))).toContain("wrong size");

    // Opening rebuilds the ZIP deterministically and every inner file matches byte for byte.
    const opened = await openParcel(p.slip, p.leaves, p.sealed, p.keyHex);
    expect(opened.bad).toBeNull();
    if (opened.bad === null) {
      expect(await sha256HexOf(opened.file)).toBe(p.slip.file);
      expect(bytesEqual(opened.file, assembleZip(cut.labels, cut.parts))).toBe(true);
      const unpacked = unzipSync(opened.file);
      expect(Object.keys(unpacked).sort()).toEqual(Object.keys(originalFiles).sort());
      for (const [k, v] of Object.entries(originalFiles)) {
        expect(bytesEqual(unpacked[k]!, v)).toBe(true);
      }
    }
  });

  it("cannot pair clean WAV clips with a silent/broken WAV file and recovers the exact WAV byte for byte", async () => {
    // Build a real 16-bit stereo 8 kHz PCM WAV with a trailing LIST/INFO chunk.
    const sampleRate = 8_000;
    const channels = 2;
    const bitsPerSample = 16;
    const blockAlign = (channels * bitsPerSample) / 8;
    const totalFrames = 24_000; // 3 seconds
    const pcm = new Uint8Array(totalFrames * blockAlign);
    const pcmView = new DataView(pcm.buffer);
    for (let f = 0; f < totalFrames; f++) {
      const sample = Math.round(Math.sin((2 * Math.PI * 440 * f) / sampleRate) * 20_000);
      pcmView.setInt16(f * 4, sample, true);
      pcmView.setInt16(f * 4 + 2, -sample, true);
    }
    const suffix = strToU8("LIST\x0c\x00\x00\x00INFOINAM\x04\x00\x00\x00mix\x00");
    const wavBytes = new Uint8Array(44 + pcm.length + suffix.length);
    const dv = new DataView(wavBytes.buffer);
    wavBytes.set(strToU8("RIFF"), 0);
    dv.setUint32(4, 36 + pcm.length + suffix.length, true);
    wavBytes.set(strToU8("WAVEfmt "), 8);
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, channels, true);
    dv.setUint32(24, sampleRate, true);
    dv.setUint32(28, sampleRate * blockAlign, true);
    dv.setUint16(32, blockAlign, true);
    dv.setUint16(34, bitsPerSample, true);
    wavBytes.set(strToU8("data"), 36);
    dv.setUint32(40, pcm.length, true);
    wavBytes.set(pcm, 44);
    wavBytes.set(suffix, 44 + pcm.length);

    const silentBrokenWav = new Uint8Array(wavBytes.length);
    silentBrokenWav.set(wavBytes.subarray(0, 44), 0);

    const cut = cutWav(wavBytes)!;
    expect(cut.whole).toBe(true);
    expect(cut.type).toBe("audio/wav");
    expect(cut.parts.length).toBeGreaterThanOrEqual(3);

    // Every sample clip is a playable RIFF/WAVE file whose PCM is an exact slice of the original.
    for (const part of cut.parts) {
      expect(text(part.subarray(0, 4))).toBe("RIFF");
      expect(text(part.subarray(8, 12))).toBe("WAVE");
    }

    // Even if a dishonest studio supplies `silentBrokenWav` as `file`, v3 seals only the clips.
    const p = await makeParcel({
      escrow: "CESCROW",
      invoice: 1052,
      milestone: 0,
      name: "master.wav",
      type: "audio/wav",
      file: silentBrokenWav,
      samples: cut,
      keyAt: "studio",
      linkSecret: "secret-in-the-link",
    });
    expect(p.slip.v).toBe(3);
    expect(p.slip.type).toBe("audio/wav");
    expect(p.sealed.length).toBe(p.slip.samples!.sizes.reduce((a, b) => a + b, 0));

    // Appending a separate silent file fails size verification.
    const smuggled = { ...p, sealed: Uint8Array.from([...p.sealed, ...silentBrokenWav]) };
    expect(await problem(smuggled, await ledger(p))).toContain("wrong size");

    // Opening rewrites the header and returns the exact original WAV byte for byte (including suffix).
    const opened = await openParcel(p.slip, p.leaves, p.sealed, p.keyHex);
    expect(opened.bad).toBeNull();
    if (opened.bad === null) {
      expect(await sha256HexOf(opened.file)).toBe(p.slip.file);
      expect(bytesEqual(opened.file, assembleWav(cut.parts))).toBe(true);
      expect(bytesEqual(opened.file, wavBytes)).toBe(true);
      expect(bytesEqual(opened.file, silentBrokenWav)).toBe(false);
    }
  });
});

it("makes a PNG its own squares only when nothing of it gets lost", () => {
  const rgba = new Uint8Array(40 * 25 * 4).map((_, i) => (i * 7) % 256); // Half transparent pixels, too.
  const plain = encodePng(40, 25, rgba);
  /** The same picture with one more chunk after its header. */
  const withChunk = (type: string, data: number[]) => {
    const body = concatBytes(new TextEncoder().encode(type), new Uint8Array(data));
    let c = ~0;
    for (const b of body) for (let k = ((c ^= b), 0); k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    const u32 = (v: number) => [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    return concatBytes(plain.subarray(0, 33), new Uint8Array(u32(data.length)), body, new Uint8Array(u32(~c >>> 0)), plain.subarray(33));
  };
  const density = (perMetre: number) => withChunk("pHYs", [0, 0, perMetre >> 8, perMetre & 255, 0, 0, perMetre >> 8, perMetre & 255, 1]);
  for (const kept of [plain, density(2835), withChunk("sRGB", [0]), withChunk("tEXt", [65, 0, 66])]) {
    const cut = cutPng(kept)!;
    expect(bytesEqual(decodePng(assemblePng(cut.grid, cut.parts)).rgba, rgba)).toBe(true);
  }
  // 300 dots per inch, a colour profile, an animation, bytes after the end, and no PNG at all.
  for (const whole of [density(11811), withChunk("iCCP", [65, 0, 0]), withChunk("acTL", [0, 0, 0, 2, 0, 0, 0, 0]), concatBytes(plain, new Uint8Array(20)), new TextEncoder().encode("no picture at all, only a text")]) {
    expect(cutPng(whole)).toBeNull();
  }
});
