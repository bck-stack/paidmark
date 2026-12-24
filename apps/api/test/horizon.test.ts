import { afterEach, describe, expect, it, vi } from "vitest";
import { horizonAccount, horizonGet } from "../src/horizon.js";

const ACCOUNT = { balances: [{ asset_type: "native", balance: "5.0000000" }] };
const answers = (...list: (Response | Error)[]) => {
  const fetchMock = vi.fn(async () => {
    const next = list.shift()!;
    if (next instanceof Error) throw next;
    return next;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

afterEach(() => vi.unstubAllGlobals());

describe("reads from Horizon", () => {
  it("asks again after a broken connection and a 503", async () => {
    const calls = answers(new TypeError("fetch failed"), new Response("", { status: 503 }), Response.json(ACCOUNT));
    expect(await horizonAccount("https://horizon.example", "GABC", [0, 0, 0])).toEqual(ACCOUNT);
    expect(calls).toHaveBeenCalledTimes(3);
  });

  it("says that an account does not exist only when Horizon says so", async () => {
    const calls = answers(new Response("", { status: 404 }));
    expect(await horizonAccount("https://horizon.example", "GABC", [0])).toBeNull();
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("reports an outage as an outage", async () => {
    answers(new Response("", { status: 503 }), new Response("", { status: 503 }));
    await expect(horizonGet("https://horizon.example/accounts/GABC", [0])).rejects.toMatchObject({ status: 502, code: "HorizonUnavailable" });
  });
});
