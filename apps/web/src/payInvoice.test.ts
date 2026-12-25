import { afterEach, describe, expect, it, vi } from "vitest";
import { orInUsdc, payInvoice } from "./payInvoice";
import { mockFetch } from "./test/fetchMock";
import * as wallet from "./wallet";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const record = { meta: { accountAddress: "CB6YPYFNLSQLRHI2TRVFTCJYCGT4NHRJ5NXMIYQ562Q4SQEGJPBVTE7Z" } } as wallet.WalletRecord;

function setup(failures: string[]) {
  const sign = vi.spyOn(wallet, "signChallenge").mockResolvedValue({ signature: new Uint8Array(64), authenticatorData: new Uint8Array(37), clientDataJson: new Uint8Array(2) } as never);
  const calls = mockFetch({
    "POST /api/invoices/7/fund/prepare": () => ({ requestId: `r${calls.length}`, challengeHex32: "00".repeat(32) }),
    "POST /api/invoices/7/fund/submit": () => {
      const code = failures.shift();
      return code ? { __status: 422, error: code, code } : { txHash: "ab" };
    },
  });
  return { sign, calls };
}

describe("payInvoice", () => {
  it("asks for one more signature when the price moved while signing", async () => {
    const { sign, calls } = setup(["AmountTooLow"]);
    const again = vi.fn();
    expect((await payInvoice(7, record.meta.accountAddress, record, again)).txHash).toBe("ab");
    expect(again).toHaveBeenCalledTimes(1);
    expect(sign).toHaveBeenCalledTimes(2);
    expect(calls.map((c) => c.path.split("/").at(-1))).toEqual(["prepare", "submit", "prepare", "submit"]);
  });

  it("goes on in USDC when the last test EURC went to somebody else, if the invoice takes USDC", async () => {
    const sign = vi.spyOn(wallet, "signChallenge").mockResolvedValue({ signature: new Uint8Array(64), authenticatorData: new Uint8Array(37), clientDataJson: new Uint8Array(2) } as never);
    const calls = mockFetch({
      "POST /api/invoices/7/fund/prepare": (body: unknown) => (JSON.stringify(body).includes("USDC") ? { requestId: "r", challengeHex32: "00".repeat(32) } : { __status: 409, error: "no test EURC left", code: "TestEurcOut" }),
      "POST /api/invoices/7/fund/submit": () => ({ txHash: "ab" }),
    });
    const job = (pay: string) => payInvoice(7, record.meta.accountAddress, record, undefined, pay);
    expect((await orInUsdc("EURC", () => true, job)).txHash).toBe("ab");
    expect(sign).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => c.path.split("/").at(-1))).toEqual(["prepare", "prepare", "submit"]);
    await expect(orInUsdc("EURC", () => false, job)).rejects.toThrow("no test EURC left");
  });

  it("does not repeat any other failure, and never asks a third time", async () => {
    const other = setup(["SlippageExceeded"]);
    await expect(payInvoice(7, record.meta.accountAddress, record)).rejects.toThrow("SlippageExceeded");
    expect(other.sign).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
    const twice = setup(["AmountTooLow", "AmountTooLow"]);
    await expect(payInvoice(7, record.meta.accountAddress, record)).rejects.toThrow("AmountTooLow");
    expect(twice.sign).toHaveBeenCalledTimes(2);
  });
});
