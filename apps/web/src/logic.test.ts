import { describe, expect, it } from "vitest";
import { accountNames, sellerIdentity, splitVaults } from "./accounts";
import { freshDemoInvoice, getCancelCode, mapLimit, normalizeCancelCode, saveCancelCode } from "./api";
import { isAutomatedRun, orderInvoices } from "./tabs/EscrowTab";
import { API_CREATOR, CONTRACTOR, MY_PASSKEY, STUDIO_OPS, TAX_VAULT, USDC_STUDIO_OPS, USDC_TAX_VAULT, makeInvoice, makeState } from "./test/fixtures";

const accounts = makeState().deployment.accounts;

describe("USDC-aware split recipients", () => {
  it("uses the USDC trustline vaults for USDC and the original vaults for XLM", () => {
    expect(splitVaults(accounts, "USDC")).toEqual({ taxVault: USDC_TAX_VAULT, studioOps: USDC_STUDIO_OPS });
    expect(splitVaults(accounts, "XLM")).toEqual({ taxVault: TAX_VAULT, studioOps: STUDIO_OPS });
  });

  it("falls back to the original vaults on a deployment without USDC vaults", () => {
    const { usdcTaxVault: _t, usdcStudioOps: _s, ...old } = accounts;
    expect(splitVaults(old, "USDC")).toEqual({ taxVault: TAX_VAULT, studioOps: STUDIO_OPS });
  });

  it("names every well-known account, including the user's own passkey", () => {
    const names = accountNames(accounts, MY_PASSKEY);
    expect(names[CONTRACTOR]).toBe("Contractor");
    expect(names[USDC_TAX_VAULT]).toBe("Tax Vault (USDC)");
    expect(names[USDC_STUDIO_OPS]).toBe("Studio Ops (USDC)");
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
  it("keep the original rail: USDC bills 5 EUR (under the 25 USDC demo cap), XLM bills 25 EUR", () => {
    expect(freshDemoInvoice("USDC")).toMatchObject({ currency: "EUR", amount: "5", pay: "USDC" });
    expect(freshDemoInvoice("XLM")).toMatchObject({ currency: "EUR", amount: "25", pay: "XLM" });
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
