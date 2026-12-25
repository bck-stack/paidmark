import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { priceTagHash, priceTagProblem, sellsAs, signPriceTag, tagLinkSecret } from "../src/price-tag.js";

const here = { networkPassphrase: "Test SDF Network ; September 2015", escrow: "CESCROW" };
const seller = Keypair.random();
const make = (extra = {}) => signPriceTag({ ...here, payTo: "GPAY", name: "Brand sheet", currency: "EUR", amount: "19.90", pay: "USDC", notify: null, until: null, ...extra }, seller);

describe("a signed price tag", () => {
  it("counts as the seller signed it, and no other way", async () => {
    const tag = await make();
    expect(await priceTagProblem(tag, here)).toBeNull();
    for (const change of [{ amount: "0.01" }, { payTo: "GOTHER" }, { name: "Other" }, { notify: "https://x.example" }, { until: 9e12 }, { seller: Keypair.random().publicKey() }, { signature: "AAAA" }])
      expect(await priceTagProblem({ ...tag, ...change }, here)).toMatch(/changed after the seller signed/);
    expect(await priceTagProblem(tag, { ...here, escrow: "CELSE" })).toMatch(/another contract/);
    expect(await priceTagProblem(await make({ until: 100 }), here, 101)).toMatch(/no longer valid/);
  });

  it("recognises its own invoice on the ledger, and none with another price, payee or tag", async () => {
    const tag = await make();
    const invoice = { document: await priceTagHash(tag), reference: "Brand sheet", invoice_currency: "EUR", invoice_amount_e7: "199000000", splits: [{ recipient: "GPAY", bps: 10_000 }] };
    expect(await sellsAs(tag, invoice)).toBe(true);
    for (const change of [{ document: null }, { invoice_amount_e7: "100000" }, { splits: [{ recipient: "GOTHER", bps: 10_000 }] }, { invoice_currency: "USDC" }]) expect(await sellsAs(tag, { ...invoice, ...change })).toBe(false);
    expect(await tagLinkSecret(tag, 1)).not.toBe(await tagLinkSecret(tag, 2));
  });
});
