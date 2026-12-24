import { describe, expect, it, vi } from "vitest";
import { Keypair, deriveDepositBoxAddress, type Deployment } from "@paidmark/sdk";
import { LiveService } from "../src/service.js";
import { HttpError, type FundFromBoxResult } from "../src/types.js";

const ESCROW = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PASSPHRASE = "Test SDF Network ; September 2015";
const PAYER = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const LIVE = 929_146_430n;

const deployment = {
  networkPassphrase: PASSPHRASE,
  rpcUrl: "https://soroban-testnet.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
  contracts: { fxGuard: { contractId: ESCROW }, accountFactory: { contractId: ESCROW }, escrow: { contractId: ESCROW }, passkeyAccount: { wasmHash: "00" } },
  references: { nativeXlmSac: XLM_SAC },
  accounts: {},
  invoices: [],
  proofs: [],
} as unknown as Deployment;

/** LiveService over an in-memory invoice and deposit box; records what it submits. */
function harness(state: { status?: string; payer?: string | null; expiry?: number; balance?: bigint; slippageBps?: number } = {}) {
  const inv = { status: "Draft", payer: null as string | null, expiry: 4_000_000_000, balance: 0n, slippageBps: 150, ...state };
  const svc = new LiveService({
    deployment,
    sponsorSecret: Keypair.random().secret(),
    channelSecret: Keypair.random().secret(),
    arbiterSecret: Keypair.random().secret(),
    log: () => undefined,
  });
  const submitted: { method: string; signers: string[] }[] = [];
  const chain = svc.chain as unknown as Record<string, unknown>;
  chain.tokenBalance = async () => inv.balance;
  // Topping up the demo wallet is not what these tests look at, and would ask the live network.
  (svc as unknown as Record<string, unknown>).topUp = async () => undefined;
  chain.read = async (_c: string, method: string) => {
    if (method === "get_invoice") {
      return {
        value: {
          id: "7",
          status: inv.status,
          payer: inv.payer,
          invoice_currency: "EUR",
          invoice_amount_e7: "20000000",
          pay_symbol: "XLM",
          pay_token: XLM_SAC,
          max_slippage_bps: inv.slippageBps,
          quoted_pay_amount_stroops: LIVE.toString(),
          expiry_ts: String(inv.expiry),
        },
        cpuInstructions: 1,
      };
    }
    if (method === "quote_invoice") return { value: { pay_amount_stroops: LIVE.toString() }, cpuInstructions: 1 };
    return { value: null, cpuInstructions: 1 };
  };
  (svc as unknown as Record<string, unknown>).relay = async (_c: string, method: string, _args: unknown, signers: object) => {
    submitted.push({ method, signers: Object.keys(signers) });
    // Like the contract: at most the amount due is locked, `refund_box` empties the box.
    const held = method === "fund_from_box" && inv.balance > LIVE ? LIVE : inv.balance;
    inv.balance -= held;
    if (method === "fund_from_box") inv.status = "Funded";
    return {
      hash: "ab".repeat(32),
      ledger: 1,
      returnValue: method === "refund_box" ? held.toString() : { funded_amount: held.toString(), funding_method: "DepositBox", locked_fx_rate_e7: "1" },
      cpuInstructions: 9,
      checkAuthCpuInstructions: 0,
      feeBumped: true,
      feeSource: "G",
      feeChargedStroops: 100,
      explorerUrl: "x",
    };
  };
  return { svc, inv, submitted };
}

const codeOf = (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => (e instanceof HttpError ? e.code : String(e)));

describe("deposit boxes", () => {
  it("names the address the escrow derives and says when the balance covers the invoice", async () => {
    const h = harness();
    const box = await h.svc.depositBox(7, PAYER);
    expect(box.address).toBe(await deriveDepositBoxAddress({ escrowContractId: ESCROW, invoiceId: 7, payer: PAYER, networkPassphrase: PASSPHRASE }));
    expect(box).toMatchObject({ dueStroops: LIVE.toString(), fundable: false, refundable: false });
    // The contract's slippage floor: 98.5 percent of the live quote.
    const floor = (LIVE * 9_850n) / 10_000n;
    h.inv.balance = floor - 1n;
    expect((await h.svc.depositBox(7, PAYER)).fundable).toBe(false);
    h.inv.balance = floor;
    expect((await h.svc.depositBox(7, PAYER)).fundable).toBe(true);
    const exact = harness({ slippageBps: 0, balance: LIVE });
    expect((await exact.svc.depositBox(7, PAYER)).fundable).toBe(true);
  });

  it("does not show an address to a payer a payable invoice is not bound to", async () => {
    expect(await codeOf(harness({ payer: OTHER }).svc.depositBox(7, PAYER))).toBe("Unauthorized");
  });

  it("locks a deposit without any signature, once for simultaneous requests", async () => {
    const h = harness({ balance: LIVE });
    const input = { mode: "already-sent", payer: PAYER } as const;
    const [a, b] = await Promise.all([h.svc.fundFromBox(7, input), h.svc.fundFromBox(7, input)]);
    expect(a).toBe(b);
    expect(a).toMatchObject({ payer: PAYER, fundedStroops: LIVE.toString(), fundingMethod: "DepositBox", transfer: null });
    expect(h.submitted).toEqual([{ method: "fund_from_box", signers: [] }]);
    expect(await codeOf(h.svc.fundFromBox(7, input))).toBe("InvalidInvoiceState");
  });

  it("sends back what came in too much, and keeps the payment when that fails", async () => {
    const h = harness({ balance: LIVE + 5_000_000n });
    const r = await h.svc.fundFromBox(7, { mode: "already-sent", payer: PAYER });
    expect(r).toMatchObject({ fundedStroops: LIVE.toString(), returned: { amountStroops: "5000000" } });
    expect(h.submitted.map((s) => s.method)).toEqual(["fund_from_box", "refund_box"]);
    // Less than 0.01 stays where it is.
    const dust = harness({ balance: LIVE + 99_999n });
    expect((await dust.svc.fundFromBox(7, { mode: "already-sent", payer: PAYER })).returned).toBeNull();
    expect(dust.submitted).toHaveLength(1);
    const stuck = harness({ balance: LIVE + 5_000_000n });
    stuck.svc.refundBox = async () => Promise.reject(new Error("no trustline"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await stuck.svc.fundFromBox(7, { mode: "already-sent", payer: PAYER })).toMatchObject({ fundedStroops: LIVE.toString(), returned: null });
    expect(warn).toHaveBeenCalledOnce();
  });

  it("records the transaction that locked the invoice as its funding, not the transfer before it", async () => {
    const h = harness({ balance: LIVE });
    const chain = h.svc.chain as unknown as Record<string, unknown>;
    chain.transfer = async () => ({ hash: "cd".repeat(32), explorerUrl: "x" });
    (h.svc as unknown as Record<string, unknown>).ensureExternalWallet = async () => Keypair.random();
    const r = await h.svc.fundFromBox(7, { mode: "demo-wallet" });
    expect(r.transfer?.txHash).toBe("cd".repeat(32));
    expect((await h.svc.getInvoice(7)).txs.funding).toBe("ab".repeat(32));
  });

  it("a demo wallet asked to pay too much sends 0.50 more, and that much comes back", async () => {
    const h = harness({ balance: 0n });
    const sent: bigint[] = [];
    const chain = h.svc.chain as unknown as Record<string, unknown>;
    chain.transfer = async (_token: string, _from: unknown, _to: string, amount: bigint) => {
      sent.push(amount);
      h.inv.balance = amount;
      return { hash: "cd".repeat(32), explorerUrl: "x" };
    };
    (h.svc as unknown as Record<string, unknown>).ensureExternalWallet = async () => Keypair.random();
    const r = await h.svc.fundFromBox(7, { mode: "demo-wallet", tooMuch: true });
    expect(sent.at(-1)).toBe(LIVE + 5_000_000n);
    expect(h.submitted.map((s) => s.method)).toEqual(["fund_from_box", "refund_box"]);
    expect(r).toMatchObject({ fundedStroops: LIVE.toString(), returned: { amountStroops: "5000000" } });
  });

  it("the sweep locks the deposit of a payer who closed the page, and then forgets the box", async () => {
    const h = harness();
    const funded: FundFromBoxResult[] = [];
    await h.svc.depositBox(7, PAYER);
    await h.svc.sweepDepositBoxes((r) => funded.push(r));
    expect(funded).toHaveLength(0);
    h.inv.balance = LIVE;
    await h.svc.sweepDepositBoxes((r) => funded.push(r));
    await h.svc.sweepDepositBoxes((r) => funded.push(r));
    expect(funded.map((r) => r.payer)).toEqual([PAYER]);
    expect(h.submitted).toHaveLength(1);
  });

  it("returns a late deposit, also when another payer funded the invoice, but not while it can still pay", async () => {
    expect(await codeOf(harness({ balance: 5n }).svc.refundBox(7, PAYER))).toBe("DepositStillPayable");
    expect(await codeOf(harness({ status: "Funded", payer: PAYER }).svc.refundBox(7, PAYER))).toBe("NothingToRefund");
    for (const h of [harness({ status: "Funded", payer: OTHER, balance: 5n }), harness({ expiry: 1, balance: 5n })]) {
      expect((await h.svc.refundBox(7, PAYER)).refundedStroops).toBe("5");
      expect(h.submitted).toEqual([{ method: "refund_box", signers: [] }]);
    }
  });
});
