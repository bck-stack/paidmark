import { afterEach, describe, expect, it, vi } from "vitest";
import { payInvoiceWithPasskey } from "./payInvoice";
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

describe("payInvoiceWithPasskey", () => {
  it("asks for one more signature when the price moved while signing", async () => {
    const { sign, calls } = setup(["AmountTooLow"]);
    expect((await payInvoiceWithPasskey(7, record)).txHash).toBe("ab");
    expect(sign).toHaveBeenCalledTimes(2);
    expect(calls.map((c) => c.path.split("/").at(-1))).toEqual(["prepare", "submit", "prepare", "submit"]);
  });

  it("does not repeat any other failure, and never asks a third time", async () => {
    const other = setup(["SlippageExceeded"]);
    await expect(payInvoiceWithPasskey(7, record)).rejects.toThrow("SlippageExceeded");
    expect(other.sign).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
    const twice = setup(["AmountTooLow", "AmountTooLow"]);
    await expect(payInvoiceWithPasskey(7, record)).rejects.toThrow("AmountTooLow");
    expect(twice.sign).toHaveBeenCalledTimes(2);
  });
});
