import { describe, expect, it } from "vitest";
import { newOfferSalt, offerSeal } from "../src/sealed-offer.js";

describe("sealed offers", () => {
  const offer = { invoice: 1037, milestone: 2, side: "client", studioBps: 6500, saltHex: "07".repeat(32) } as const;

  // contracts/paidmark-escrow/src/test.rs checks the same two hashes.
  it("hashes the bytes the contract hashes", async () => {
    expect(await offerSeal(offer)).toBe("b5653748958a77dc50d52228ee7d60e5549ad75b30db72ea754e67899948f2f6");
    expect(await offerSeal({ ...offer, side: "studio", studioBps: 4000 })).toBe("e13b39e57eb02432bfcfd743a9b4b64a83caeae48f573cdad2e80e3da61cf4bd");
  });

  it("uses a new salt every time and refuses a short one", async () => {
    expect(newOfferSalt()).toMatch(/^[0-9a-f]{64}$/);
    expect(newOfferSalt()).not.toBe(newOfferSalt());
    expect(() => offerSeal({ ...offer, saltHex: "07" })).toThrow("32 bytes");
  });
});
