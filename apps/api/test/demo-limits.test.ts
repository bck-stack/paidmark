import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Keypair, PaidmarkContractError, type Deployment } from "@paidmark/sdk";
import { createApp } from "../src/app.js";
import { DEMO_AMOUNT_LIMIT_MESSAGE, DEMO_FUNDING_CAP_E7, withinDemoFundingCap } from "../src/demo-limits.js";
import { LiveService } from "../src/service.js";
import { HttpError } from "../src/types.js";
import { listen, postJson } from "./helpers.js";

/** Demo sponsor abuse guard: fund-demo, the demo wallet and passkey top-ups stop above 50 EUR / 55 USD. */

const ESCROW = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const DEMO = "CCGWFF2CXTUDZVD6ZKMB4AIQI2A5MWMQ2SV7W3OXMVTSY57XH7RB5JRF";
const MY_PASSKEY = "CDYLUPAZE64P6XYWOUSOKHYFLX7G64XYT3OUGUNL4645I4NT6ECBWTLY";

const deployment = {
  networkPassphrase: "Test SDF Network ; September 2015",
  rpcUrl: "https://soroban-testnet.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
  contracts: {
    fxGuard: { contractId: ESCROW },
    accountFactory: { contractId: "CCMKHMRFC367TWH7EDCDQD4RP3L5JXOQMSX64LOEGYWJ2JQTKTOBGLPG" },
    escrow: { contractId: ESCROW },
    passkeyAccount: { wasmHash: "00" },
  },
  references: { nativeXlmSac: XLM_SAC, usdcSac: USDC_SAC },
  accounts: {},
  invoices: [],
  proofs: [],
} as unknown as Deployment;

interface Inv {
  currency: "EURC" | "USDC";
  amountE7: string;
  pay?: "XLM" | "USDC";
  payer?: string | null;
}

const codeOf = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
    return "resolved";
  } catch (e) {
    return e instanceof HttpError ? e.code : String(e);
  }
};

/** LiveService with chain reads, demo payer setup, top-ups and relaying stubbed; records every side effect. */
function harness(inv: Inv, opts: { payerBalance?: bigint } = {}) {
  const sponsor = Keypair.random();
  const channel = Keypair.random();
  const arbiter = Keypair.random();
  const svc = new LiveService({ deployment, sponsorSecret: sponsor.secret(), channelSecret: channel.secret(), arbiterSecret: arbiter.secret(), log: () => undefined });
  const effects: string[] = [];
  const pay = inv.pay ?? "XLM";
  const chain = svc.chain as unknown as Record<string, unknown>;
  chain.read = async (_contractId: string, method: string) => {
    if (method === "get_invoice") {
      return {
        value: {
          id: "1050",
          status: "Draft",
          payer: inv.payer ?? null,
          invoice_currency: inv.currency,
          invoice_amount_e7: inv.amountE7,
          pay_symbol: pay,
          also_accepts: [], dates: { early_until: "0", early_bps: 0, due_ts: "0", late_bps: 0 },
          pay_token: pay === "XLM" ? XLM_SAC : USDC_SAC,
          milestones: [{ label: "a", bps: 10_000 }],
          released: [false],
          max_slippage_bps: 150,
          quoted_pay_amount_stroops: "929146430",
          expiry_ts: "4000000000",
        },
        cpuInstructions: 1,
      };
    }
    if (method === "quote_invoice") return { value: { pay_amount_stroops: "929146430" }, cpuInstructions: 1 };
    if (method === "get_signer") return { value: { credential_id: "01", public_key: "04" }, cpuInstructions: 1 };
    if (method === "get_config") return { value: { arbiter: arbiter.publicKey() }, cpuInstructions: 1 };
    return { value: null, cpuInstructions: 1 };
  };
  chain.tokenBalance = async () => opts.payerBalance ?? 0n;
  chain.prepareInvoke = async () => {
    effects.push("prepareInvoke");
    return { payload: new Uint8Array(32), validUntil: 1 };
  };
  const s = svc as unknown as Record<string, unknown>;
  s.ensureDemoPayer = async () => {
    effects.push("ensureDemoPayer");
    return { account: DEMO, passkey: {} };
  };
  s.passkeySigner = () => ({});
  s.ensureDemoPayerXlm = async () => {
    effects.push("topUpDemoPayer");
    return null;
  };
  s.ensureSettlementFunds = async () => {
    effects.push("ensureSettlementFunds");
    return null;
  };
  s.ensureExternalWallet = async () => {
    effects.push("ensureExternalWallet");
    return {};
  };
  s.topUp = async () => {
    effects.push("topUp");
    return "ab".repeat(32);
  };
  s.relay = async (_c: string, method: string) => {
    effects.push(`relay:${method}`);
    return { hash: "ab".repeat(32), ledger: 1, returnValue: { funded_amount: "929146430", locked_fx_rate_e7: "1" }, cpuInstructions: 9, checkAuthCpuInstructions: 4, feeBumped: true, feeSource: sponsor.publicKey(), feeChargedStroops: 100, explorerUrl: "x" };
  };
  return { svc, effects };
}

describe("demo funding cap", () => {
  it("is 50 EUR and 55 USD, inclusive", () => {
    expect(DEMO_FUNDING_CAP_E7.EURC).toBe(500_000_000n);
    expect(DEMO_FUNDING_CAP_E7.EUR).toBe(500_000_000n);
    expect(withinDemoFundingCap("EUR", "500000000")).toBe(true);
    expect(withinDemoFundingCap("EUR", "500000001")).toBe(false);
    expect(DEMO_FUNDING_CAP_E7.USDC).toBe(550_000_000n);
    expect(withinDemoFundingCap("EURC", "500000000")).toBe(true);
    expect(withinDemoFundingCap("EURC", "500000001")).toBe(false);
    expect(withinDemoFundingCap("USDC", "550000000")).toBe(true);
    expect(withinDemoFundingCap("USDC", "550000001")).toBe(false);
    // Showcase and fresh demo invoices: #1003 (25 EUR), #1008 (5 EUR), 2 EUR passkey invoices.
    for (const e7 of ["250000000", "50000000", "20000000"]) expect(withinDemoFundingCap("EURC", e7)).toBe(true);
    expect(withinDemoFundingCap("XLM", "1")).toBe(false);
    expect(withinDemoFundingCap("EURC", "not a number")).toBe(false);
  });

  it("fundDemo rejects a 50.01 EUR invoice with 400 DemoAmountLimitExceeded before touching the demo payer", async () => {
    const h = harness({ currency: "EURC", amountE7: "500100000" });
    const err = await h.svc.fundDemo(1050).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 400, code: "DemoAmountLimitExceeded", message: DEMO_AMOUNT_LIMIT_MESSAGE });
    expect(h.effects).toEqual([]);
  });

  it("fundDemo rejects a 55.01 USD invoice and a 1,000,000 EUR invoice", async () => {
    expect(await codeOf(harness({ currency: "USDC", amountE7: "550100000" }).svc.fundDemo(1050))).toBe("DemoAmountLimitExceeded");
    expect(await codeOf(harness({ currency: "EURC", amountE7: "10000000000000" }).svc.fundDemo(1050))).toBe("DemoAmountLimitExceeded");
  });

  it("fundDemo pays the new amount when a price update lands between quote and payment, once", async () => {
    const h = harness({ currency: "EURC", amountE7: "250000000" });
    const s = h.svc as unknown as Record<string, unknown>;
    const relay = s.relay as (...a: unknown[]) => Promise<unknown>;
    let short = 1;
    s.relay = async (...a: unknown[]) => {
      if (short-- > 0) throw new PaidmarkContractError("HostError: Error(Contract, #22)");
      return relay(...a);
    };
    expect((await h.svc.fundDemo(1050)).fundedStroops).toBe("929146430");
    expect(h.effects.filter((e) => e === "topUpDemoPayer")).toHaveLength(2);
    short = 2;
    await expect(h.svc.fundDemo(1050)).rejects.toMatchObject({ errorName: "AmountTooLow" });
    short = 0;
    s.relay = async () => Promise.reject(new PaidmarkContractError("HostError: Error(Contract, #21)"));
    await expect(h.svc.fundDemo(1050)).rejects.toBeInstanceOf(PaidmarkContractError);
  });

  it("fundDemo funds invoices up to exactly 50 EUR and 55 USD", async () => {
    for (const inv of [
      { currency: "EURC", amountE7: "500000000" },
      { currency: "EURC", amountE7: "250000000" },
      { currency: "USDC", amountE7: "550000000", pay: "USDC" },
    ] as Inv[]) {
      const h = harness(inv);
      const r = await h.svc.fundDemo(1050);
      expect(r.fundedStroops).toBe("929146430");
      expect(h.effects).toContain("ensureDemoPayer");
      expect(h.effects).toContain("relay:deposit_for_invoice");
      // A USDC payment restocks the demo payer afterwards; the payer does not wait for it.
      expect(h.effects.at(-1)).toBe(inv.pay === "USDC" ? "ensureSettlementFunds" : "relay:deposit_for_invoice");
    }
  });

  it("the demo wallet refuses an XLM invoice above 50 EUR before it sends anything", async () => {
    const h = harness({ currency: "EURC", amountE7: "600000000" });
    expect(await codeOf(h.svc.fundFromBox(1050, { mode: "demo-wallet" }))).toBe("DemoAmountLimitExceeded");
    expect(h.effects).toEqual([]);
  });

  it("fundPrepare tops up my passkey only within the cap; above it the passkey must hold the funds itself", async () => {
    const small = harness({ currency: "EURC", amountE7: "20000000" });
    await small.svc.fundPrepare(1050, MY_PASSKEY);
    expect(small.effects).toEqual(["ensureSettlementFunds", "prepareInvoke"]);

    const big = harness({ currency: "EURC", amountE7: "1000000000" });
    expect(await codeOf(big.svc.fundPrepare(1050, MY_PASSKEY))).toBe("DemoAmountLimitExceeded");
    expect(big.effects).toEqual([]);

    const selfFunded = harness({ currency: "EURC", amountE7: "1000000000" }, { payerBalance: 929146430n });
    await selfFunded.svc.fundPrepare(1050, MY_PASSKEY);
    expect(selfFunded.effects).toEqual(["prepareInvoke"]);
  });

  it("fundWarm tops up only the passkey an unpaid invoice is bound to, within the cap", async () => {
    const bound = harness({ currency: "EURC", amountE7: "20000000", payer: MY_PASSKEY, pay: "USDC" });
    await bound.svc.fundWarm(1050);
    expect(bound.effects).toEqual(["ensureSettlementFunds"]);
    const unbound = harness({ currency: "EURC", amountE7: "20000000" });
    expect(await codeOf(unbound.svc.fundWarm(1050))).toBe("Unauthorized");
    const big = harness({ currency: "EURC", amountE7: "1000000000", payer: MY_PASSKEY });
    expect(await codeOf(big.svc.fundWarm(1050))).toBe("DemoAmountLimitExceeded");
    expect([...unbound.effects, ...big.effects]).toEqual([]);
  });

  it("runs one top-up at a time per account, so paying during a warm-up never buys twice", async () => {
    const h = harness({ currency: "EURC", amountE7: "20000000", pay: "USDC" });
    delete (h.svc as unknown as Record<string, unknown>).ensureSettlementFunds;
    const s = h.svc as unknown as { topUpSettlementFunds: unknown; ensureSettlementFunds(holder: string, inv: unknown, amount: bigint): Promise<string | null> };
    let balance = 0n;
    const sent: bigint[] = [];
    s.topUpSettlementFunds = async (_h: string, _i: unknown, amount: bigint) => {
      const before = balance;
      await new Promise((r) => setTimeout(r, 5));
      if (before >= amount) return null;
      sent.push(amount - before);
      balance = amount;
      return "ab";
    };
    const inv = { pay_token: USDC_SAC };
    await Promise.all([s.ensureSettlementFunds(MY_PASSKEY, inv, 102n), s.ensureSettlementFunds(MY_PASSKEY, inv, 100n)]);
    expect(sent).toEqual([102n]);
  });
});

describe("POST /api/invoices/:id/fund-demo above the demo cap", () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    ({ server, base } = await listen(createApp(harness({ currency: "EURC", amountE7: "750000000" }).svc, { writeLimitPerMinute: 1000 })));
  });
  afterAll(() => server.close());

  it("answers HTTP 400 DemoAmountLimitExceeded with the cap message", async () => {
    const res = await postJson(base, "/api/invoices/1050/fund-demo");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: DEMO_AMOUNT_LIMIT_MESSAGE, code: "DemoAmountLimitExceeded" });
  });
});
