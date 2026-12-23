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
  it("is a 0-dependency script with no network calls and no innerHTML", () => {
    const js = paidmarkButtonScript();
    expect(js).not.toMatch(/fetch\(|XMLHttpRequest|innerHTML|import\s|require\(|https?:\/\//);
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

  it("builds an escaped copyable snippet", () => {
    expect(paidmarkEmbedSnippet("https://pay.example.com/", 1008)).toBe(`<script src="https://pay.example.com${EMBED_SCRIPT_PATH}" data-invoice="1008" async></script>`);
    expect(paidmarkEmbedSnippet("https://x.io", "7", 'Pay "now"')).toContain('data-label="Pay &quot;now&quot;"');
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
