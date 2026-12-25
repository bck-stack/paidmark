import { describe, expect, it } from "vitest";
import { PaidmarkContractError, bytesEqual, scValToNative, verifyAssertionLocally, type Deployment, type xdr } from "@paidmark/sdk";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdVerifyDeployment } from "../src/deployment-check.js";
import { HELP, cmdAddress, cmdAudit, cmdInvoice, cmdQuote, cmdStatus, cmdVerifyPasskey, parseArgs, type Chain } from "../src/commands.js";

const ESCROW = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const FX = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const FACTORY = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63";

const deployment = {
  contracts: {
    escrow: { contractId: ESCROW },
    fxGuard: { contractId: FX },
    accountFactory: { contractId: FACTORY },
  },
  accounts: { demoPayerPasskeyAccount: "CXXX" },
  proofs: [{ step: 6, txHash: "ab".repeat(32) }],
} as unknown as Deployment;

function stubChain(calls: string[] = []): Chain {
  return {
    async latestLedger() {
      return { sequence: 6_400_000, protocolVersion: 30 };
    },
    async read<T>(contractId: string, method: string, args: xdr.ScVal[] = []) {
      calls.push(`${contractId}.${method}`);
      const native = args.map((a) => scValToNative(a));
      let value: unknown;
      switch (method) {
        case "health":
          value = { xlm_usd_e7: "1105854", usdc_usd_e7: "9999025", eur_usd_e7: "10694372", usdc_depeg_healthy: true, stale: false, secondary_eur_usd_e7: "10682000", secondary_eur_fresh: true, eur_deviation_bps: 11, secondary_xlm_usd_e7: "1105000", secondary_usdc_usd_e7: "9998000", diverged: false, max_deviation_bps: 200 };
          break;
        case "get_stats":
          value = { total_invoices: 3, funded_invoices: 3, completed_invoices: 1, direct_reconciliations: 1, next_invoice_id: "1004" };
          break;
        case "quote_settlement":
          expect(native[0]).toBe("EUR");
          expect(native[2]).toBe("XLM");
          value = {
            pay_amount_stroops: "24176000000",
            fx_rate_e7: "96704000",
            invoice_price_e7: "10694372",
            pay_usd_e7: "1105854",
            invoice_usd_e7: "2673593000",
            oracle_timestamp: "1797943800",
            ledger_sequence: 6_400_000,
          };
          break;
        case "get_invoice":
          value = {
            id: String(native[0]),
            reference: "Q4 Design Retainer",
            status: "Completed",
            invoice_amount_e7: "250000000",
            invoice_currency: "EUR",
            pay_symbol: "XLM",
            max_slippage_bps: 150,
            funded_amount: "2417600000",
            released_amount: "2417600000",
            funding_method: "MuxedDeposit",
            milestones: [
              { label: "Delivery", bps: 5000 },
              { label: "Sign-off", bps: 5000 },
            ],
            released: [true, true],
            splits: [{ recipient: "CA", bps: 10000 }],
          };
          break;
        case "get_receipts":
          value = [{ milestone_index: 0, payout_amount: "1208800000", released_ledger: 10 }];
          break;
        case "verify_assertion": {
          const [pk, , sig, rpHash] = native as [Uint8Array, Uint8Array, Record<string, Uint8Array>, Uint8Array | null];
          // Mirrors the contract: a pinned RP ID hash must match authenticatorData[0..32].
          if (rpHash && !bytesEqual(new Uint8Array(sig.authenticator_data!).slice(0, 32), new Uint8Array(rpHash))) {
            throw new PaidmarkContractError("HostError: Error(Contract, #26)");
          }
          value = await verifyAssertionLocally(new Uint8Array(pk), {
            signature: new Uint8Array(sig.signature!),
            authenticatorData: new Uint8Array(sig.authenticator_data!),
            clientDataJson: new Uint8Array(sig.client_data_json!),
          });
          break;
        }
        default:
          throw new Error(`unexpected ${method}`);
      }
      return { value: value as T, cpuInstructions: 1234 };
    },
  };
}

describe("argument parsing", () => {
  it("parses commands, positionals and flags", () => {
    expect(parseArgs(["quote", "--currency", "EUR", "--amount=250", "--json"])).toEqual({
      command: "quote",
      positional: [],
      flags: { currency: "EUR", amount: "250", json: true },
    });
    expect(parseArgs(["address", "1001"]).positional).toEqual(["1001"]);
    expect(parseArgs([]).command).toBe("help");
  });

  it("documents every command", () => {
    for (const c of ["status", "quote", "address", "invoice", "verify-passkey", "audit", "verify-deployment"]) expect(HELP).toContain(c);
  });
});

describe("commands", () => {
  it("status prints ledger, Reflector prices and escrow stats", async () => {
    const out: string[] = [];
    const calls: string[] = [];
    await cmdStatus(stubChain(calls), deployment, (l) => out.push(l));
    expect(out[0]).toContain("protocol 30");
    expect(out[1]).toContain("EUR/USD $1.0694");
    expect(out[2]).toBe("Chainlink        EUR/USD $1.0682  (11 bps apart)");
    expect(out.join("\n")).toContain("RedStone         XLM $0.1105");
    expect(out[5]).toContain("3 invoices");
    expect(calls).toEqual([`${FX}.health`, `${ESCROW}.get_stats`]);
  });

  it("quote sends EUR (fiat feed), i128 amount and XLM to fx-guard", async () => {
    const out: string[] = [];
    const q = await cmdQuote(stubChain(), deployment, { currency: "EUR", amount: "250", pay: "XLM" }, (l) => out.push(l));
    expect(q.pay_amount_stroops).toBe("24176000000");
    expect(out[0]).toBe("250.00 EUR = 2,417.6000000 XLM");
  });

  it("quote validates its flags", async () => {
    await expect(cmdQuote(stubChain(), deployment, { currency: "GBP" }, () => {})).rejects.toThrow(/EUR or USD/);
    await expect(cmdQuote(stubChain(), deployment, { pay: "BTC" }, () => {})).rejects.toThrow(/USDC, EURC or XLM/);
    await expect(cmdQuote(stubChain(), deployment, { amount: "0" }, () => {})).rejects.toThrow(/positive/);
  });

  it("address derives a verified W address", () => {
    const out: string[] = [];
    expect(cmdAddress(deployment, "1001", (l) => out.push(l))).toBe(
      "WDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCAAAAAAAAAAD5F2AM",
    );
    expect(out[1]).toContain("invoice id 1001");
    expect(() => cmdAddress(deployment, "abc", () => {})).toThrow(/usage/);
  });

  it("invoice prints milestones, splits and receipts", async () => {
    const out: string[] = [];
    const inv = await cmdInvoice(stubChain(), deployment, "1001", (l) => out.push(l));
    expect(inv.status).toBe("Completed");
    expect(out.join("\n")).toContain("milestone 2: Sign-off 50%  released");
    expect(out.join("\n")).toContain("receipt for milestone 1");
  });

  it("verify-passkey sends a real W3C assertion that verifies", async () => {
    const out: string[] = [];
    const r = await cmdVerifyPasskey(stubChain(), deployment, (l) => out.push(l));
    expect(r.verified).toBe(true);
    expect(out[0]).toContain("local WebCrypto verify: true");
    expect(out.join("\n")).toContain("stellar.expert");
  });

  it("verify-passkey pins the RP ID and shows a wrong-origin rejection", async () => {
    const out: string[] = [];
    const calls: string[] = [];
    const r = await cmdVerifyPasskey(stubChain(calls), deployment, (l) => out.push(l));
    expect(r.wrongOriginRejection).toBe("RpIdMismatch");
    expect(calls.filter((c) => c.endsWith(".verify_assertion"))).toHaveLength(2);
    expect(out.join("\n")).toContain("RP ID paidmark.local pinned): true");
    expect(out.join("\n")).toContain("rejected with RpIdMismatch");
  });
});

describe("checks that need no key", () => {
  const books = (balance: string): Chain => ({
    latestLedger: async () => ({ sequence: 7, protocolVersion: 30 }),
    async read<T>(_id: string, method: string) {
      const value: Record<string, unknown> = {
        list_invoice_ids: ["1001"],
        get_invoice: { id: "1001", status: "Funded", pay_symbol: "USDC", pay_token: FX, milestones: [{ label: "a", bps: 10000 }], released: [false], splits: [], funded_amount: "50000000", released_amount: "0", dates: { early_until: "0", early_bps: 0, due_ts: "0", late_bps: 0 }, discount_amount: "0", late_fee_e7: "0", refunded_amount: "0" },
        get_receipts: [],
        tracked_balance: "50000000",
        total_held_shares: "0",
        balance,
      };
      return { value: value[method] as T, cpuInstructions: 1 };
    },
  });

  it("audit passes on matching books and fails when the contract owns less than it owes", async () => {
    const out: string[] = [];
    expect(await cmdAudit(books("50000000"), deployment, (l) => out.push(l))).toBe(true);
    expect(out.at(-1)).toContain("The books add up: 1 invoices");
    expect(await cmdAudit(books("49999999"), deployment, (l) => out.push(l))).toBe(false);
    expect(out.join("\n")).toContain("MISMATCH USDC");
  });

  it("verify-deployment compares ledger, record and local build", async () => {
    const code = new TextEncoder().encode("wasm");
    const wasmHash = createHash("sha256").update(code).digest("hex");
    const d = { network: "testnet", contracts: Object.fromEntries(["fxGuard", "accountFactory", "escrow", "passkeyAccount", "depositBox", "income"].map((k) => [k, { wasmHash }])) } as unknown as Deployment;
    const server = { getContractWasmByContractId: async () => code, getContractWasmByHash: async () => code };
    const out: string[] = [];
    expect(await cmdVerifyDeployment(server, d, {}, (l) => out.push(l))).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "wasm-"));
    try {
      for (const n of ["fx_guard", "account_factory", "escrow", "passkey_account", "deposit_box", "income"]) writeFileSync(join(dir, `paidmark_${n}.wasm`), n === "escrow" ? "other" : "wasm");
      expect(await cmdVerifyDeployment(server, d, { "wasm-dir": dir }, (l) => out.push(l))).toBe(false);
      expect(out.filter((l) => l.startsWith("MISMATCH"))).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
