import { describe, expect, it } from "vitest";
import {
  EMBED_DEFAULT_LABEL,
  EMBED_SCRIPT_PATH,
  decodeJwtClaims,
  parseAnchorToml,
  sep24AssetLimits,
  shouldRetryWithPreferred,
  paidmarkButtonScript,
  paidmarkEmbedSnippet,
  withUserVerificationFallback,
} from "../src/index.js";

describe("embeddable Pay with Paidmark button", () => {
  it("is a 0-dependency script without innerHTML or a fixed address", () => {
    const js = paidmarkButtonScript();
    expect(js).not.toMatch(/XMLHttpRequest|innerHTML|import\s|require\(|https?:\/\//);
    expect(js).toContain("/?invoice=");
    expect(js).toContain(JSON.stringify(EMBED_DEFAULT_LABEL));
    expect(js).toContain("textContent");
    expect(new Function(js)).toBeTypeOf("function");
  });

  it("renders one link to the invoice checkout, keeping only digits of data-invoice", () => {
    const inserted: Record<string, unknown>[] = [];
    const attrs: Record<string, string> = { "data-invoice": "1008<x>" };
    const script = {
      src: "https://pay.example.com/embed/paidmark-button.js",
      nextSibling: null,
      getAttribute: (k: string) => attrs[k] ?? null,
      parentNode: { insertBefore: (el: Record<string, unknown>) => inserted.push(el) },
    };
    const fakeDocument = {
      currentScript: script,
      createElement: () => {
        const el: Record<string, unknown> = { style: {} };
        el.setAttribute = (k: string, v: string) => (el[k] = v);
        return el;
      },
    };
    new Function("document", paidmarkButtonScript())(fakeDocument);
    expect(inserted).toHaveLength(1);
    const a = inserted[0]!;
    expect(a.href).toBe("https://pay.example.com/?invoice=1008");
    expect(a.textContent).toBe(EMBED_DEFAULT_LABEL);
    expect(a.rel).toBe("noopener noreferrer");
    expect(a["data-paidmark-invoice"]).toBe("1008");
    // No numeric id: nothing is rendered.
    attrs["data-invoice"] = "abc";
    new Function("document", paidmarkButtonScript())(fakeDocument);
    expect(inserted).toHaveLength(1);
  });

  it("draws the card of a locked file only for data-locked, and follows the sale", async () => {
    const element = (tag: string) => ({ tag, style: {} as Record<string, string>, children: [] as unknown[], isConnected: true, setAttribute(k: string, v: string) { Object.assign(this, { [k]: v }); }, appendChild(c: unknown) { this.children.push(c); } });
    type El = ReturnType<typeof element> & Record<string, unknown>;
    const run = async (locked: string | null, answers: object[]) => {
      const inserted: El[] = [];
      const asked: unknown[][] = [];
      const waits: (() => void)[] = [];
      const doc = {
        hidden: false,
        createElement: element,
        currentScript: { src: "https://pay.example.com/embed/paidmark-button.js", nextSibling: null, getAttribute: (k: string) => ({ "data-invoice": "1008", "data-locked": locked })[k] ?? null, parentNode: { insertBefore: (el: El) => inserted.push(el) } },
      };
      const fetchStub = async (...a: unknown[]) => (asked.push(a), { ok: true, json: async () => answers.shift() });
      new Function("document", "fetch", "setTimeout", paidmarkButtonScript())(doc, fetchStub, (f: () => void) => waits.push(f));
      await new Promise((r) => setTimeout(r, 0));
      return { inserted, asked, waits };
    };
    const plain = await run(null, []);
    expect(plain.asked).toEqual([]);
    expect(plain.inserted[0]!.tag).toBe("a");

    const sale = { invoiceId: 1008, label: "Brand sheet", amount: "2.00 EUR", preview: null };
    const { inserted, asked, waits } = await run("s3cret/", [{ ...sale, state: "unpaid" }, { ...sale, state: "locked", preview: "data:image/webp;base64,AA" }, { ...sale, state: "open", preview: "https://evil.example/x.png" }]);
    const [img, row, link] = inserted[0]!.children as El[];
    expect(asked[0]).toEqual(["https://pay.example.com/embed/locked/1008", { headers: { "x-paidmark-link": "s3cret/" } }]);
    expect(link!.href).toBe("https://pay.example.com/?invoice=1008#k=s3cret%2F");
    expect(link!.textContent).toBe("Pay 2.00 EUR and lock it in");
    expect((row!.children as El[]).map((e) => e.textContent)).toEqual(["Brand sheet", "2.00 EUR"]);
    waits.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    expect(img!.src).toBe("data:image/webp;base64,AA");
    expect(link!.textContent).toBe("Look closer, approve and open it");
    waits.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    // Paid: no further question, and never a picture from somewhere else.
    expect([link!.textContent, img!.src, waits.length]).toEqual(["Paid. Open the file", "data:image/webp;base64,AA", 0]);
  });

  it("builds an escaped copyable snippet", () => {
    expect(paidmarkEmbedSnippet("https://pay.example.com/", 1008)).toBe(`<script src="https://pay.example.com${EMBED_SCRIPT_PATH}" data-invoice="1008" async></script>`);
    expect(paidmarkEmbedSnippet("https://x.io", "7", 'Pay "now"')).toContain('data-label="Pay &quot;now&quot;"');
    expect(paidmarkEmbedSnippet("https://x.io", 7, undefined, 's"k')).toContain('data-locked="s&quot;k"');
    expect(() => paidmarkEmbedSnippet("https://x.io", "abc")).toThrow();
  });
});

describe("SDF Test Anchor discovery", () => {
  const toml = `ACCOUNTS = ["GCSG"]
SIGNING_KEY = "GCHLHDBOKG2JWMJQBTLSL5XG6NO7ESXI2TAQKZXCXWXB5WI2X6W233PR"
NETWORK_PASSPHRASE = "Test SDF Network ; September 2015"
TRANSFER_SERVER_SEP0024 = "https://testanchor.stellar.org/sep24"
WEB_AUTH_FOR_CONTRACTS_ENDPOINT = "https://testanchor.stellar.org/sep45/auth"
WEB_AUTH_CONTRACT_ID = "CD3LA6RKF5D2FN2R2L57MWXLBRSEWWENE74YBEFZSSGNJRJGICFGQXMX"

[[CURRENCIES]]
SIGNING_KEY = "GOTHER"`;

  it("reads the SEP-45 and SEP-24 endpoints from stellar.toml", () => {
    expect(parseAnchorToml(toml)).toMatchObject({
      signingKey: "GCHLHDBOKG2JWMJQBTLSL5XG6NO7ESXI2TAQKZXCXWXB5WI2X6W233PR",
      webAuthForContractsEndpoint: "https://testanchor.stellar.org/sep45/auth",
      webAuthContractId: "CD3LA6RKF5D2FN2R2L57MWXLBRSEWWENE74YBEFZSSGNJRJGICFGQXMX",
      transferServerSep24: "https://testanchor.stellar.org/sep24",
      webAuthEndpoint: null,
    });
    expect(sep24AssetLimits({ deposit: { USDC: { enabled: true, min_amount: 1, max_amount: 10 } } }, "USDC")).toEqual({
      deposit: { enabled: true, min_amount: 1, max_amount: 10 },
      withdraw: null,
    });
    const jwt = `x.${Buffer.from(JSON.stringify({ sub: "CABC" })).toString("base64url")}.y`;
    expect(decodeJwtClaims(jwt)).toEqual({ sub: "CABC" });
    expect(decodeJwtClaims("nope")).toBeNull();
  });
});

describe("WebAuthn user verification", () => {
  it("asks for required first and falls back to preferred only when the browser rejects it", async () => {
    const seen: string[] = [];
    const r = await withUserVerificationFallback(async (uv) => {
      seen.push(uv);
      if (uv === "required") throw Object.assign(new Error("no UV"), { name: "NotSupportedError" });
      return "ok";
    });
    expect(r).toBe("ok");
    expect(seen).toEqual(["required", "preferred"]);
    const once: string[] = [];
    await expect(
      withUserVerificationFallback(async (uv) => {
        once.push(uv);
        throw Object.assign(new Error("cancelled"), { name: "NotAllowedError" });
      }),
    ).rejects.toThrow("cancelled");
    expect(once).toEqual(["required"]);
    expect(shouldRetryWithPreferred({ name: "ConstraintError" })).toBe(true);
    expect(shouldRetryWithPreferred(null)).toBe(false);
  });
});
