import { describe, expect, it, vi } from "vitest";
import { accountNames, sellerIdentity } from "./accounts";
import { api, freshDemoInvoice, payOptions, getCancelCode, mapLimit, normalizeCancelCode, saveCancelCode } from "./api";
import { isAutomatedRun, orderInvoices } from "./tabs/EscrowTab";
import { API_CREATOR, CONTRACTOR, MY_PASSKEY, TAX_VAULT, USDC_STUDIO_OPS, USDC_TAX_VAULT, makeInvoice, makeState } from "./test/fixtures";

describe("a server that restarts", () => {
  it("is named as the reason, and the API's own errors are passed on as they are", async () => {
    vi.stubGlobal("fetch", async () => new Response("Bad Gateway", { status: 502, headers: { "content-type": "text/plain" } }));
    await expect(api.selfTest()).rejects.toMatchObject({ code: "NoAnswer", message: expect.stringContaining("try again") });
    vi.stubGlobal("fetch", async () => Response.json({ error: "Horizon does not answer", code: "HorizonUnavailable" }, { status: 502 }));
    await expect(api.selfTest()).rejects.toMatchObject({ code: "HorizonUnavailable", message: "Horizon does not answer" });
    vi.unstubAllGlobals();
  });
});

describe("names and choices", () => {
  it("offers EURC for euro invoices only", () => {
    expect(payOptions("EUR").map((o) => o.value)).toEqual(["USDC", "EURC", "XLM"]);
    expect(payOptions("USD").map((o) => o.value)).toEqual(["USDC", "XLM"]);
  });

  it("names every well-known account, including the user's own passkey", () => {
    const names = accountNames(makeState(), MY_PASSKEY);
    expect(names[CONTRACTOR]).toBe("Contractor");
    expect(names[USDC_TAX_VAULT]).toBe("Tax Vault");
    expect(names[USDC_STUDIO_OPS]).toBe("Studio Ops");
    expect(names[MY_PASSKEY]).toBe("My passkey");
    expect(accountNames(undefined)).toEqual({});
  });
});

describe("seller identity", () => {
  it("tells the user's own passkey, another passkey, the demo relayer and a wallet apart", () => {
    expect(sellerIdentity(MY_PASSKEY, { apiCreator: API_CREATOR, ownAccount: MY_PASSKEY })).toEqual({ kind: "own-passkey", label: "Your passkey smart account" });
    expect(sellerIdentity(MY_PASSKEY, { apiCreator: API_CREATOR, ownAccount: null }).kind).toBe("passkey");
    expect(sellerIdentity(API_CREATOR, { apiCreator: API_CREATOR, ownAccount: MY_PASSKEY })).toEqual({ kind: "relayer", label: "Demo relayer (quick demo)" });
    expect(sellerIdentity(TAX_VAULT, { apiCreator: API_CREATOR }).kind).toBe("wallet");
  });
});

describe("fresh demo invoices", () => {
  it("keep the original asset: EURC bills 2 EUR, USDC bills 5 EUR (under the 25 USDC demo cap), XLM bills 25 EUR", () => {
    expect(freshDemoInvoice("USDC")).toMatchObject({ currency: "EUR", amount: "5", pay: "USDC" });
    expect(freshDemoInvoice("XLM")).toMatchObject({ currency: "EUR", amount: "25", pay: "XLM" });
    expect(freshDemoInvoice("EURC")).toMatchObject({ currency: "EUR", amount: "2", pay: "EURC" });
    expect(freshDemoInvoice().pay).toBe("USDC");
    expect(freshDemoInvoice("USDC").milestones.reduce((a, m) => a + m.bps, 0)).toBe(10_000);
  });
});

describe("cancel codes in this browser", () => {
  it("only stores 32-character hex codes, keyed by invoice id", () => {
    expect(normalizeCancelCode(" ABCDEF0123456789abcdef0123456789 ")).toBe("abcdef0123456789abcdef0123456789");
    expect(normalizeCancelCode("xyz")).toBeNull();
    expect(saveCancelCode(1031, "nope")).toBe(false);
    expect(saveCancelCode(1031, "a".repeat(32))).toBe(true);
    expect(getCancelCode(1031)).toBe("a".repeat(32));
    expect(getCancelCode(1032)).toBeNull();
  });
});

describe("invoice list ordering", () => {
  it("features funded showcase invoices first (#1003, then the USDC showcase), then real ones, and hides automated runs", () => {
    const list = [
      makeInvoice({ id: "1001", status: "Completed", reference: "Q4 Design Retainer" }),
      makeInvoice({ id: "1003", reference: "Website Rebuild Phase 2", pay_symbol: "XLM" }),
      makeInvoice({ id: "1008" }),
      makeInvoice({ id: "1010", reference: "Smoke Test Retainer" }),
      makeInvoice({ id: "1011", reference: "Client work" }),
    ];
    const { real, automated } = orderInvoices(list, [1001, 1003, 1008]);
    expect(real.map((i) => i.id)).toEqual(["1003", "1008", "1001", "1011"]);
    expect(automated.map((i) => i.id)).toEqual(["1010"]);
    expect(isAutomatedRun("QA-12")).toBe(true);
    expect(isAutomatedRun("Probe 3")).toBe(true);
    expect(isAutomatedRun("Quarterly retainer")).toBe(false);
  });
});

describe("mapLimit", () => {
  it("keeps order and never runs more than the limit at once", async () => {
    let active = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return n * 10;
    });
    expect(out).toEqual([10, 20, 30, 40, 50, 60]);
    expect(peak).toBe(2);
  });
});
