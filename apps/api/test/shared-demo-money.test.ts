import { Keypair, type Deployment } from "@paidmark/sdk";
import { describe, expect, it } from "vitest";
import { LiveService } from "../src/service.js";

const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const HOLDER = "CCGWFF2CXTUDZVD6ZKMB4AIQI2A5MWMQ2SV7W3OXMVTSY57XH7RB5JRF";
const soon = (): Promise<void> => new Promise((r) => setTimeout(r, 1));

type Shared = {
  spendShared<T>(holder: string, token: string, amount: bigint, pay: (due: () => bigint) => Promise<T>): Promise<T>;
  ensureSettlementFunds(holder: string, inv: unknown, amount: () => bigint): Promise<string | null>;
};

/** A service whose one account holds `balance`, with top-ups and payments that take a moment. */
function harness(balance: bigint) {
  const svc = new LiveService({
    deployment: { networkPassphrase: "Test SDF Network ; September 2015", rpcUrl: "https://rpc.invalid", horizonUrl: "https://horizon.invalid", contracts: { escrow: { contractId: HOLDER }, accountFactory: { contractId: HOLDER }, fxGuard: { contractId: HOLDER }, passkeyAccount: { wasmHash: "00" } }, references: { usdcSac: USDC }, accounts: {}, invoices: [], proofs: [] } as unknown as Deployment,
    sponsorSecret: Keypair.random().secret(),
    log: () => undefined,
  });
  const topUps: bigint[] = [];
  const s = svc as unknown as Shared & Record<string, unknown>;
  (svc.chain as unknown as Record<string, unknown>).tokenBalance = async () => balance;
  s.sendDemoUsdc = async (_to: string, need: bigint) => {
    await soon();
    balance += need;
    topUps.push(need);
    return "hash";
  };
  const pay = (amount: bigint) =>
    s.spendShared(HOLDER, USDC, amount, async (due) => {
      await s.ensureSettlementFunds(HOLDER, { pay_token: USDC, pay_symbol: "USDC" }, due);
      await soon();
      if (balance < amount) throw new Error("balance is not sufficient to spend");
      balance -= amount;
    });
  return { pay, topUps, left: () => balance };
}

describe("payments out of one shared demo account", () => {
  it("covers every payment that starts in the same second", async () => {
    const h = harness(120n);
    await Promise.all([h.pay(107n), h.pay(107n), h.pay(107n)]);
    expect(h.left()).toBeGreaterThanOrEqual(0n);
    // Each top-up brings no more than the payment it is for.
    expect(h.topUps.every((t) => t <= 107n)).toBe(true);
  });

  it("asks for nothing more once the earlier payments are through", async () => {
    const h = harness(100n);
    await h.pay(60n);
    await h.pay(40n);
    expect(h.topUps).toEqual([]);
  });
});
