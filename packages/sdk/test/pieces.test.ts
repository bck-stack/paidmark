import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  COVER_BYTES, PIECE, bytesEqual, checkParcel, concatBytes, coverParcel, cutFile, cutMovie, cutMp3, freeSamples, isMp3, linkPass, makeParcel, movieSample, newLinkSecret, openParcel, openSample, packParcel, parcelHash, partProblem, piecesOfRuns, placeSample, playableMp3,
  readMovie, runsOfPieces, sampleKeys, sealedBytes, sealedSample, slipProblem, uncover, unpackParcel, type CutSamples, type Parcel,
} from "../src/index.js";

const film = new Uint8Array(readFileSync(new URL("./fixtures/film.mp4", import.meta.url)));
const lock = (file: Uint8Array, samples: CutSamples | null, over: Partial<Parameters<typeof makeParcel>[0]> = {}) =>
  makeParcel({ escrow: "CESCROW", invoice: 7, milestone: 0, name: "work", type: samples?.type ?? "", file, samples, linkSecret: "link", ...over });
const onLedger = async (p: Parcel) => ({ fileHash: await parcelHash(p.slip), keyHash: p.slip.key, piecesRoot: p.slip.pieces });
/** What the client's device has after it opened sample `n`: only these pieces. */
const opened = (p: Parcel & { keyHex: string }, n: number) => placeSample(p.slip, n, openSample(p.slip, p.leaves, n, sealedSample(p.slip, p.sealed, n), sampleKeys(p.slip, p.keyHex, n))!);

describe("samples that are pieces of the file", () => {
  it("names pieces as runs and reads them back", () => {
    expect(runsOfPieces([7, 3, 4, 5, 9, 4])).toEqual([3, 3, 7, 1, 9, 1]);
    expect(piecesOfRuns([3, 3, 7, 1, 9, 1])).toEqual([3, 4, 5, 7, 9]);
  });

  it("shows clips of a film from its own bytes, and gives the film back unchanged", async () => {
    const cut = cutFile(film, "film.mp4")!;
    expect(cut).toMatchObject({ type: "video/mp4", grid: null });
    expect(cut.labels).toHaveLength(12);
    expect(cut.labels[1]).toBe("0:01.0 to 0:02.0");
    const p = await lock(film, cut);
    expect(p.slip.v).toBe(4);
    expect(p.sealed).toHaveLength(film.length);
    expect(slipProblem(p.slip)).toBeNull();
    for (let n = 0; n < 12; n++) {
      const part = opened(p, n);
      expect(part.open.size).toBeLessThan(film.length / PIECE / 2);
      const clip = movieSample(part, p.slip.samples!.labels, n);
      if (typeof clip === "string") throw new Error(clip);
      // The clip is a film of its own with one second of pictures and of sound.
      const own = readMovie(clip.bytes)!;
      expect(own.tracks.map((t) => [t.kind, Math.round(t.times.at(-1)! / t.scale)])).toEqual([["vide", 1], ["soun", 1]]);
      expect(own.tracks[0]!.sizes).toHaveLength(10);
    }
    const all = await openParcel(p.slip, p.leaves, p.sealed, p.keyHex);
    expect(all.bad === null && bytesEqual(all.file, film)).toBe(true);
  });

  it("the server takes such a delivery, with the key or without it", async () => {
    for (const keyAt of ["server", "studio"] as const) {
      const p = await lock(film, cutMovie(film), { keyAt });
      const sent = unpackParcel(packParcel(p));
      expect((await checkParcel(sent, await onLedger(p))).problem).toBeNull();
    }
  });

  it("does not show a part under a name that is not its own", async () => {
    const cut = cutMovie(film)!;
    const swapped = { ...cut, labels: [cut.labels[1]!, cut.labels[0]!, ...cut.labels.slice(2)] };
    const p = await lock(film, swapped);
    expect(movieSample(opened(p, 0), p.slip.samples!.labels, 0)).toContain("is not a part of the locked film");
    // Pieces of another clip under the right name.
    const mixed = { ...cut, pieces: [cut.pieces![5]!, ...cut.pieces!.slice(1)] };
    const q = await lock(film, mixed);
    expect(movieSample(opened(q, 0), q.slip.samples!.labels, 0)).toContain("is not a part of the locked film");
  });

  it("shows nothing for a file that only claims to be a film", async () => {
    const junk = Uint8Array.from({ length: film.length }, (_, i) => (i * 7) % 256);
    const p = await lock(junk, cutMovie(film));
    expect(movieSample(opened(p, 3), p.slip.samples!.labels, 3)).toContain("is not a part of the locked film");
    expect(cutMovie(junk)).toBeNull();
  });

  it("refuses a slip whose pieces do not fit the file", async () => {
    const p = await lock(film, cutMovie(film));
    const s = p.slip.samples!;
    const last = Math.ceil(film.length / PIECE);
    const wrong = (pieces: unknown, sizes = s.sizes) => slipProblem({ ...p.slip, samples: { ...s, pieces, sizes } });
    expect(wrong(s.pieces)).toBeNull();
    for (const runs of [[], [0], [0, 0], [-1, 2], [last, 1], [4, 2, 1, 1], [0.5, 1], ["0", 1]]) expect(wrong([runs, ...s.pieces!.slice(1)])).toBe("the delivery slip has wrong samples");
    expect(wrong(s.pieces!.slice(1))).toBe("the delivery slip has wrong samples");
    expect(wrong(s.pieces, [s.sizes[0]! + 1, ...s.sizes.slice(1)])).toBe("the delivery slip has wrong samples");
    expect(slipProblem({ ...p.slip, samples: null })).toBe("the delivery slip has wrong samples");
    expect(slipProblem({ ...p.slip, samples: { ...s, type: "text/html" } })).toBe("the delivery slip has wrong samples");
  });

  it("binds the choice of pieces to the ledger", async () => {
    const p = await lock(film, cutMovie(film));
    const s = p.slip.samples!;
    const other = { ...p.slip, samples: { ...s, pieces: [...s.pieces!.slice(1), s.pieces![0]!] } };
    expect(await parcelHash(other)).not.toBe(await parcelHash(p.slip));
  });

  it("never opens more than half of a delivery with few parts", () => {
    const of = (n: number) => freeSamples({ grid: null, labels: Array.from({ length: n }, () => "") });
    expect([1, 2, 3, 5, 8, 10, 40].map(of)).toEqual([1, 1, 1, 2, 4, 5, 5]);
  });
});

/** An MP3 of `n` frames at 128 kbit/s and 44.1 kHz, every one with other content. */
const mp3 = (n: number, tag = true): Uint8Array => {
  const frames = Array.from({ length: n }, (_, i) => {
    const pad = i % 3 === 0 ? 1 : 0;
    const f = new Uint8Array(417 + pad).fill(1 + (i % 200));
    f.set([0xff, 0xfb, 0x90 | (pad << 1), 0]);
    return f;
  });
  const id3 = Uint8Array.of(0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 6, 1, 2, 3, 4, 5, 6);
  const end = new Uint8Array(128);
  end.set([0x54, 0x41, 0x47]);
  return tag ? concatBytes(id3, ...frames, end) : concatBytes(...frames);
};

describe("MP3", () => {
  it("is cut between frames, and the clips are the file byte for byte", async () => {
    for (const file of [mp3(2300), mp3(400, false)]) {
      const cut = cutFile(file, "song.mp3")!;
      expect(cut).toMatchObject({ type: "audio/mpeg", whole: true });
      expect(cut.parts).toHaveLength(12);
      expect(bytesEqual(concatBytes(...cut.parts), file)).toBe(true);
      const p = await lock(file, cut);
      expect(p.slip).toMatchObject({ v: 3, type: "audio/mpeg", size: file.length });
      expect((await checkParcel(unpackParcel(packParcel(p)), await onLedger(p))).problem).toBeNull();
      const all = await openParcel(p.slip, p.leaves, p.sealed, p.keyHex);
      expect(all.bad === null && !all.loose && bytesEqual(all.file, file)).toBe(true);
    }
    expect(cutMp3(mp3(2300))!.labels.slice(0, 2)).toEqual(["0:00 to 0:05", "0:05 to 0:10"]);
  });

  it("finds a clip that is not made of whole frames", async () => {
    const cut = cutMp3(mp3(2300))!;
    const short = { ...cut, parts: cut.parts.map((c, i) => (i === 4 ? c.slice(0, -9) : c)) };
    const p = await lock(mp3(2300), short);
    expect(partProblem(p.slip, 4, short.parts[4]!)).toBe("clip 5 is not a plain part of the promised sound");
    expect(partProblem(p.slip, 3, short.parts[3]!)).toBeNull();
    expect((await checkParcel(p, await onLedger(p))).problem).toBe("clip 5 is not a plain part of the promised sound");
  });

  it("a clip does not claim the length of the whole recording", () => {
    const file = mp3(400);
    file.set([0x58, 0x69, 0x6e, 0x67], 16 + 36); // "Xing" in the first frame, after the ID3 tag.
    expect(playableMp3(file)).toHaveLength(file.length - 16 - 418);
    expect(playableMp3(mp3(400))).toHaveLength(file.length - 16);
    expect(playableMp3(mp3(400, false))).toHaveLength(mp3(400, false).length);
  });

  it("is not seen in anything else", () => {
    expect(isMp3(mp3(20))).toBe(true);
    expect(isMp3(Uint8Array.from({ length: 90_000 }, (_, i) => (i * 31) % 256))).toBe(false);
    expect(isMp3(concatBytes(mp3(20), new Uint8Array(70_000)))).toBe(false);
    expect(cutMp3(mp3(10))).toBeNull();
  });
});

describe("the second lock", () => {
  it("leaves the server with a key and nothing it opens, and the client with the file it was promised", async () => {
    const secret = newLinkSecret();
    const p = await lock(film, cutMovie(film), { linkSecret: secret });
    const sent = packParcel(await coverParcel(p, secret));
    const there = unpackParcel(sent);
    expect(there).toMatchObject({ covered: true, keyHex: p.keyHex });
    expect(there.sealed).toHaveLength(sealedBytes(p.slip) + COVER_BYTES);
    expect((await checkParcel(there, await onLedger(p))).problem).toBeNull();
    // Neither the secret nor the sealed file is in what was sent.
    expect(Buffer.from(sent).includes(Buffer.from(secret))).toBe(false);
    expect(Buffer.from(sent).includes(Buffer.from(p.sealed.subarray(0, 64)))).toBe(false);
    // With the key and everything else it has, the server gets no piece open.
    const tried = await openParcel(there.slip, there.leaves, there.sealed.slice(0, film.length), there.keyHex!);
    expect(tried.bad).toMatchObject({ piece: 0 });
    const mine = await uncover(there.sealed, secret);
    expect(bytesEqual(mine!, p.sealed)).toBe(true);
    expect(await uncover(there.sealed, newLinkSecret())).toBeNull();
    expect(await uncover(there.sealed.map((b, i) => (i === 99 ? b ^ 1 : b)), secret)).toBeNull();
    expect(await uncover(Uint8Array.of(1, 2), secret)).toBeNull();
  });

  it("shows the server a pass that is not the secret, and lets old links work as before", async () => {
    const secret = newLinkSecret();
    expect(secret).toMatch(/^p_[A-Za-z0-9_-]{24}$/);
    const pass = await linkPass(secret);
    expect(pass).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await linkPass("an-older-secret-of-a-link")).toBe("an-older-secret-of-a-link");
    const old = await lock(film, null, { linkSecret: "an-older-secret-of-a-link" });
    expect(await coverParcel(old, "an-older-secret-of-a-link")).toBe(old);
  });

  it("is left out where the server has to compare samples or has no key anyway", async () => {
    const secret = newLinkSecret();
    const beside = await lock(film, { grid: null, type: "text/plain", labels: ["a", "b"], parts: [Uint8Array.of(1), Uint8Array.of(2)] }, { linkSecret: secret });
    expect(await coverParcel(beside, secret)).toBe(beside);
    const studio = await lock(film, null, { linkSecret: secret, keyAt: "studio" });
    expect(await coverParcel(studio, secret)).toBe(studio);
    const sneaked = { ...beside, sealed: concatBytes(new Uint8Array(COVER_BYTES), beside.sealed), covered: true };
    expect((await checkParcel(sneaked, await onLedger(beside))).problem).toContain("cannot be covered");
  });
});
