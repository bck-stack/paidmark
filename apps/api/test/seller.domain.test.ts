import { describe, expect, it } from "vitest";
import { NoSuchFile, readPublicText } from "../src/delivery.js";
import { SellerDomains } from "../src/seller.js";

const G = "GCH5WHIRNCHA2J23YDM2O2SYDBCAHUJ6YKTLM74FEI7DV4IOJR4N5WEN";
const C = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";

describe("which website vouches for a seller", () => {
  it("compares the account with the site's list", async () => {
    const asked: string[] = [];
    const s = new SellerDomains(async (d) => {
      asked.push(d);
      if (d === "down.example") throw new Error("the site did not answer in time");
      return `ACCOUNTS = ["${C}"]`;
    });
    expect((await s.check(C, "studio.example")).status).toBe("verified");
    expect((await s.check(G, "studio.example")).status).toBe("mismatch");
    expect(await s.check(C, "down.example")).toMatchObject({ status: "unreachable", reason: "the site did not answer in time" });
    expect(await s.check(C, null)).toMatchObject({ status: "none", domain: null });
    expect(asked).toEqual(["studio.example", "down.example"]);
    await s.check(C, "studio.example", true);
    expect(asked).toHaveLength(3);
  });

  it("treats a site without the file as one that does not know the account", async () => {
    const s = new SellerDomains(async () => {
      throw new NoSuchFile("the site answered HTTP 404");
    });
    expect(await s.check(C, "bank.example")).toMatchObject({ status: "mismatch", reason: "the site answered HTTP 404" });
  });

  it("uses the home_domain of a classic account when the link names no site", async () => {
    const s = new SellerDomains(async () => `ACCOUNTS = ["${G}"]`, async (a) => (a === G ? "studio.example" : null));
    expect(await s.check(G, null)).toMatchObject({ domain: "studio.example", status: "verified" });
    expect(await s.check(G, "other.example")).toMatchObject({ domain: "other.example" });
  });

  it("asks again soon after a failure, later after an answer", async () => {
    let now = 0;
    let up = false;
    let asked = 0;
    const s = new SellerDomains(
      async () => {
        asked++;
        if (!up) throw new Error("down");
        return `ACCOUNTS = ["${C}"]`;
      },
      undefined,
      () => now,
    );
    await s.check(C, "studio.example");
    up = true;
    now = 16_000;
    expect((await s.check(C, "studio.example")).status).toBe("verified");
    now = 60_000;
    await s.check(C, "studio.example");
    expect(asked).toBe(2);
  });

  it("never connects to a private address", async () => {
    const inside = ((_h: string, _o: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) => cb(null, [{ address: "10.0.0.7", family: 4 }])) as never;
    await expect(readPublicText("https://studio.example/.well-known/stellar.toml", inside)).rejects.toThrow("not a public address");
  });
});
