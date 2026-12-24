import { describe, expect, it } from "vitest";
import { normalizeDomain, sellerToml, tomlAccounts } from "../src/index.js";

const G = "GCH5WHIRNCHA2J23YDM2O2SYDBCAHUJ6YKTLM74FEI7DV4IOJR4N5WEN";
const C = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";

describe("the website behind a seller", () => {
  it("accepts public host names only", () => {
    expect(normalizeDomain(" https://Studio.Example/about ")).toBe("studio.example");
    expect(normalizeDomain("xn--pple-43d.com")).toBe("xn--pple-43d.com");
    for (const bad of ["", "localhost", "10.0.0.1", "studio", "a.local", "studio.example:8080", "user@studio.example", "\u0430pple.com", "-a.com"]) expect(normalizeDomain(bad), bad).toBeNull();
  });

  it("reads ACCOUNTS of a stellar.toml, and only that", () => {
    expect(tomlAccounts(sellerToml([G, C], "Test"))).toEqual([G, C]);
    expect(tomlAccounts(`# ACCOUNTS = ["${G}"]\nSIGNING_KEY = "${G}"\nACCOUNTS = [\n  "${C}", # main\n]\n`)).toEqual([C]);
    expect(tomlAccounts(`[[CURRENCIES]]\nACCOUNTS = ["${G}"]\n`)).toEqual([]);
    expect(tomlAccounts("<html>not found</html>")).toEqual([]);
  });
});
