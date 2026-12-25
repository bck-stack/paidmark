import { describe, expect, it } from "vitest";
import { linkCard, pageFor } from "../src/page.js";

const HTML = '<html><head><meta name="description" content="old" /><title>old</title></head><body></body></html>';

describe("the card of a pasted link", () => {
  it("says which invoice a pay link opens", () => {
    const page = pageFor(HTML, "https://paidmark.example", { invoice: "1040" });
    expect(page).toContain("<title>Invoice #1040 on Paidmark</title>");
    expect(page).toContain('<meta property="og:title" content="Invoice #1040 on Paidmark" />');
    expect(page).toContain('<meta property="og:image" content="https://paidmark.example/og.png" />');
    expect(page).not.toContain('content="old"');
  });

  it("takes nothing but digits from the address", () => {
    for (const invoice of ['1"><script>', "-1", "", ["1", "2"], { a: "1" }, "1".repeat(13)]) expect(linkCard({ invoice }).title).toBe("Paidmark: your client pays, the file opens");
  });
});
