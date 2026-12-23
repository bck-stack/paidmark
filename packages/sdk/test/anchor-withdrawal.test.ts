import { describe, expect, it } from "vitest";
import { Address } from "@stellar/stellar-sdk";
import { scv, withdrawalTransfer, type Sep24Transaction } from "../src/index.js";

const ACCOUNT = "CB6YPYFNLSQLRHI2TRVFTCJYCGT4NHRJ5NXMIYQ562Q4SQEGJPBVTE7Z";
const USDC = "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
/** Fields of a live testanchor.stellar.org withdrawal waiting for the transfer. */
const WAITING: Sep24Transaction = {
  id: "91cacfdc-b587-448e-9608-40f7f52d8d1f",
  kind: "withdrawal",
  status: "pending_user_transfer_start",
  amount_in: "1",
  amount_in_asset: `stellar:${USDC}`,
  amount_out: "0.9",
  from: ACCOUNT,
  withdraw_anchor_account: "GBN4NNCDGJO4XW4KQU3CBIESUJWFVBUZPOKUZHT7W7WRB7CWOA7BXVQF",
  withdraw_memo: "9126742598010460953",
  withdraw_memo_type: "id",
};

describe("SEP-24 withdrawal transfer", () => {
  it("reads destination, memo id and amount from the anchor's transaction", () => {
    expect(withdrawalTransfer(WAITING, ACCOUNT, USDC)).toEqual({ anchorAccount: WAITING.withdraw_anchor_account, memoId: "9126742598010460953", amountStroops: "10000000" });
    expect(withdrawalTransfer({ ...WAITING, amount_in: "2.5000001" }, ACCOUNT, USDC).amountStroops).toBe("25000001");
  });

  it("puts the memo id into the muxed destination, as a contract account sends no memo", () => {
    const to = Address.fromScVal(scv.muxedAccount(WAITING.withdraw_anchor_account!, WAITING.withdraw_memo!)).toString();
    // The address of live transfer 07a1efaa0d31..., which the anchor matched and completed.
    expect(to).toBe("MBN4NNCDGJO4XW4KQU3CBIESUJWFVBUZPOKUZHT7W7WRB7CWOA7BW7VIWQEY5VW3DFX2K");
  });

  it.each<[string, Partial<Sep24Transaction>, RegExp]>([
    ["a deposit", { kind: "deposit" }, /not a withdrawal/],
    ["a finished withdrawal", { status: "completed" }, /not waiting/],
    ["someone else's withdrawal", { from: "CCGWFF2CXTUDZVD6ZKMB4AIQI2A5MWMQ2SV7W3OXMVTSY57XH7RB5JRF" }, /belongs to/],
    ["another asset", { amount_in_asset: "stellar:native" }, /not USDC/],
    ["a text memo", { withdraw_memo_type: "text", withdraw_memo: "abc" }, /memo id/],
    ["no destination", { withdraw_anchor_account: undefined }, /no G/],
    ["a zero amount", { amount_in: "0" }, /invalid amount/],
    ["a negative amount", { amount_in: "-1" }, /invalid amount/],
  ])("refuses %s", (_name, change, message) => {
    expect(() => withdrawalTransfer({ ...WAITING, ...change }, ACCOUNT, USDC)).toThrow(message);
  });
});
