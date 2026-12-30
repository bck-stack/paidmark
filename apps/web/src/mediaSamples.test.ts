import { expect, it } from "vitest";
import { filmPreview, isPdf, pdfWork } from "./mediaSamples";
import { pageLabel, samplePages } from "./pdfPages";

it("leaves every other kind of file alone", async () => {
  const zip = { name: "a.zip", type: "application/zip" } as File;
  expect(await pdfWork(zip)).toBeNull();
  expect(await filmPreview(zip)).toBeNull();
  expect([isPdf(zip), isPdf({ name: "A.PDF", type: "" } as File)]).toEqual([false, true]);
});

it("spreads the sample pages over a long document, and both sides count the same", () => {
  expect(samplePages(3)).toEqual([0, 1, 2]);
  const pages = samplePages(200);
  expect(pages).toHaveLength(60);
  expect([pages[0], pages[1], pages[59]]).toEqual([0, 3, 196]);
  expect(samplePages(200, pages.length)).toEqual(pages);
  expect(pageLabel(pages[1]!)).toBe("Page 4");
});
