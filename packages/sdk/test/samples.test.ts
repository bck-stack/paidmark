import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { cutFile, sameSamples } from "../src/index.js";

const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const essay = Array.from({ length: 400 }, (_, i) => `Line ${i + 1} of the essay, with \u00e9 and \u20ac.`).join("\n");

describe("samples of files that are no picture", () => {
  it("a text comes back whole when its blocks are put together", () => {
    const c = cutFile(bytes(essay), "essay.md")!;
    expect(c.type).toBe("text/plain");
    expect(c.parts.map(text).join("")).toBe(essay);
    expect(c.parts.length).toBeGreaterThan(10);
    expect(c.labels[0]).toMatch(/^Lines 1 to \d+$/);
    expect(c.labels.at(-1)).toMatch(/400$/);
  });

  it("a file too short to be cut, or of another kind, has none", () => {
    expect(cutFile(bytes("one line"), "note.txt")).toBeNull();
    expect(cutFile(Uint8Array.of(0, 1, 2, 255, 254), "sound.bin")).toBeNull();
    expect(cutFile(Uint8Array.of(0x50, 0x4b, 3, 4, 9, 9), "broken.zip")).toBeNull();
  });

  it("a small archive uses v3 self-contained raw inner files and falls back to v2 when over 64 files", () => {
    const zip = zipSync({ "src/app.ts": strToU8("export const a = 1;"), "logo.png": Uint8Array.of(137, 80, 78, 71, 0), "README.md": strToU8("x".repeat(7000)), "empty/": new Uint8Array() });
    const c = cutFile(zip, "work.zip")!;
    expect(c.whole).toBe(true);
    expect(c.type).toBe("application/octet-stream");
    expect(c.labels).toEqual(["README.md", "logo.png", "src/app.ts"]);
    expect(text(c.parts[0]!)).toBe("x".repeat(7000));
    expect([...c.parts[1]!]).toEqual([137, 80, 78, 71, 0]);
    expect(text(c.parts[2]!)).toBe("export const a = 1;");

    // Archives with more than 64 files fall back to v2 head snippets (not whole).
    const bigEntries: Record<string, Uint8Array> = {};
    for (let i = 0; i < 66; i++) bigEntries[`f${String(i).padStart(2, "0")}.txt`] = strToU8(`file ${i}`);
    const big = cutFile(zipSync(bigEntries), "big.zip")!;
    expect(big.whole).toBeUndefined();
    expect(big.type).toBe("text/plain");
  });

  it("Word, PowerPoint and Excel files show their text", () => {
    const p = (s: string) => `<w:p><w:r><w:t>${s}</w:t></w:r></w:p>`;
    const word = zipSync({ "word/document.xml": strToU8(`<w:document>${Array.from({ length: 200 }, (_, i) => p(`Clause ${i + 1} &amp; more`)).join("")}</w:document>`) });
    const w = cutFile(word, "contract.docx")!;
    expect(w.labels[0]).toMatch(/^Paragraphs 1 to/);
    expect(text(w.parts[0]!)).toContain("Clause 1 & more\nClause 2 & more");
    const slides = Object.fromEntries([1, 2, 10].map((n) => [`ppt/slides/slide${n}.xml`, strToU8(`<a:p><a:t>Slide text ${n}</a:t></a:p>`)]));
    const s = cutFile(zipSync({ "ppt/presentation.xml": strToU8("<p/>"), ...slides }), "deck.pptx")!;
    expect([s.labels, s.parts.map(text)]).toEqual([["Slide 1", "Slide 2", "Slide 3"], ["Slide text 1", "Slide text 2", "Slide text 10"]]);
    const rows = Array.from({ length: 300 }, (_, i) => `<row r="${i}"><c t="s"><v>0</v></c><c><v>${i}</v></c></row>`).join("");
    const x = cutFile(zipSync({ "xl/workbook.xml": strToU8("<w/>"), "xl/sharedStrings.xml": strToU8("<si><t>Total</t></si>"), "xl/worksheets/sheet1.xml": strToU8(rows) }), "sheet.xlsx")!;
    expect(text(x.parts[0]!)).toMatch(/^Total\t0\nTotal\t1\n/);
  });

  it("whoever has the file can compare the samples", () => {
    const file = bytes(essay);
    const c = cutFile(file, "essay.md")!;
    expect(sameSamples(file, "essay.md", c.labels, c.parts)).toBe(true);
    expect(sameSamples(file, "essay.md", c.labels, [bytes("a better first page"), ...c.parts.slice(1)])).toBe(false);
    expect(sameSamples(file, "essay.md", c.labels.slice(1), c.parts.slice(1))).toBe(false);
    expect(sameSamples(bytes("short"), "essay.md", c.labels, c.parts)).toBeNull();
  });
});
