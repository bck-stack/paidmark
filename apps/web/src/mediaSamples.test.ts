import { expect, it } from "vitest";
import { clips, cutMedia, timeLabel, wav } from "./mediaSamples";

const RATE = 100;
const tone = (secs: number) => Float32Array.from({ length: secs * RATE }, (_, i) => Math.sin(i / 5));

it("writes a WAV file any player reads", () => {
  const out = wav(Float32Array.of(0, 1, -1, 2), 22_050);
  const v = new DataView(out.buffer);
  const word = (at: number) => String.fromCharCode(...out.slice(at, at + 4));
  expect([word(0), word(8), word(12), word(36)]).toEqual(["RIFF", "WAVE", "fmt ", "data"]);
  expect([v.getUint32(4, true), v.getUint32(24, true), v.getUint32(28, true), v.getUint32(40, true)]).toEqual([out.length - 8, 22_050, 44_100, 8]);
  // Louder than the format allows is cut, not wrapped around.
  expect([0, 1, 2, 3].map((i) => v.getInt16(44 + 2 * i, true))).toEqual([0, 32_767, -32_767, 32_767]);
});

it("names parts closer than two seconds with tenths, so that no two have the same name", () => {
  expect(clips(tone(12), RATE)!.labels.slice(0, 2)).toEqual(["0:00.0 to 0:01.0", "0:01.0 to 0:02.0"]);
  expect([timeLabel(61.25, 0.5), timeLabel(61.25, 5)]).toEqual(["1:01.2", "1:01"]);
});

it("cuts a long recording into clips over its whole length", () => {
  const s = clips(tone(600), RATE)!;
  expect(s.parts).toHaveLength(20);
  expect(s.labels.slice(0, 2)).toEqual(["0:00 to 0:05", "0:30 to 0:35"]);
  expect(s.parts[0]!.length).toBe(44 + 5 * RATE * 2);
});

it("five clips of a short recording never make up the whole, and a very short one has none", () => {
  const s = clips(tone(24), RATE)!;
  const clipSecs = (s.parts[0]!.length - 44) / 2 / RATE;
  expect(5 * clipSecs).toBeLessThan(24 / 2);
  expect(clips(tone(5), RATE)).toBeNull();
});

it("leaves every other kind of file alone", async () => {
  expect(await cutMedia({ name: "a.zip", type: "application/zip" } as File)).toBeNull();
});
