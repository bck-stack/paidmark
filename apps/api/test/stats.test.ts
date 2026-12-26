import { Keypair, type Deployment } from "@paidmark/sdk";
import { describe, expect, it, vi } from "vitest";
import { LiveService } from "../src/service.js";

const ESCROW = "CCGWFF2CXTUDZVD6ZKMB4AIQI2A5MWMQ2SV7W3OXMVTSY57XH7RB5JRF";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

/** A service whose ledger has one invoice. `tracked` is what the contract says it keeps, look by look. */
function harness(tracked: string[]) {
  const svc = new LiveService({
    deployment: { networkPassphrase: "Test SDF Network ; September 2015", rpcUrl: "https://rpc.invalid", horizonUrl: "https://horizon.invalid", contracts: { escrow: { contractId: ESCROW }, accountFactory: { contractId: ESCROW }, fxGuard: { contractId: ESCROW }, passkeyAccount: { wasmHash: "00" } }, references: { nativeXlmSac: XLM }, accounts: {}, invoices: [], proofs: [] } as unknown as Deployment,
    sponsorSecret: Keypair.random().secret(),
    log: () => undefined,
  });
  let look = 0;
  const invoice = { id: "1001", status: "Funded", pay_token: XLM, pay_symbol: "XLM", funded_amount: "100", released_amount: "0", refunded_amount: "0", splits: [], milestones: [] };
  Object.assign(svc as unknown as Record<string, unknown>, { invoicesOf: async () => [{ invoice, receipts: [] }] });
  const chain = svc.chain as unknown as Record<string, unknown>;
  chain.latestLedger = async () => ({ sequence: 1 });
  chain.tokenBalance = async () => 1_000n;
  chain.read = vi.fn(async (_id: string, method: string) => {
    if (method === "tracked_balance") return { value: tracked[Math.min(look++, tracked.length - 1)] };
    if (method === "get_stats") return { value: { next_invoice_id: "1002", total_invoices: "1", funded_invoices: "1", completed_invoices: "0", refunded_invoices: "0", milestones_released: "0", direct_reconciliations: "0", total_funded_usd_e7: "0" } };
    if (method === "health") return { value: { prices: [], sources: [] } };
    return { value: "0" };
  });
  return { stats: () => svc.stats(), looks: () => look };
}

describe("the contract's balance next to its invoices", () => {
  it("looks again when a payment landed between the two reads", async () => {
    const h = harness(["40", "100"]);
    const { snapshot } = await h.stats();
    expect(snapshot.strandedStroops).toBe("0");
    expect(h.looks()).toBe(2);
  });

  it("still shows a difference that stays", async () => {
    const h = harness(["40"]);
    const { snapshot } = await h.stats();
    expect(snapshot.strandedStroops).toBe("60");
    expect(snapshot.escrowBalance[0]!.invariantHolds).toBe(false);
    expect(h.looks()).toBe(4);
  });
});
