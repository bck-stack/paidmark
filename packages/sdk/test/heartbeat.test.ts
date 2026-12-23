import { describe, expect, it } from "vitest";
import {
  PaidmarkContractError,
  createSoftwarePasskey,
  reflectorFingerprint,
  reflectorSnapshotOf,
  runLiveHeartbeat,
  verifyHeartbeatRun,
  type HeartbeatChain,
} from "../src/index.js";

const deployment = {
  contracts: {
    fxGuard: { contractId: "CFX" },
    accountFactory: { contractId: "CFACTORY" },
    escrow: { contractId: "CESCROW" },
  },
  rpIdPinning: { rpId: "paidmark.local" },
} as never;

const fx = {
  eur_usd_e7: "10690000",
  usdc_usd_e7: "9998000",
  xlm_usd_e7: "1138000",
  oldest_timestamp: "1798000000",
  usdc_depeg_healthy: true,
  stale: false,
  secondary_xlm_usd_e7: "1136700",
  secondary_usdc_usd_e7: "9997800",
  secondary_fresh: true,
  secondary_eur_usd_e7: "10682000",
  secondary_eur_fresh: true,
  eur_deviation_bps: 7,
  xlm_deviation_bps: 11,
  usdc_deviation_bps: 0,
  max_deviation_bps: 200,
  diverged: false,
};

function chain(overrides: Partial<Record<string, unknown>> = {}): HeartbeatChain & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    latestLedger: async () => ({ sequence: 6_390_000, protocolVersion: 30 }),
    read: async <T>(contractId: string, method: string): Promise<{ value: T; cpuInstructions: number }> => {
      calls.push(`${contractId}.${method}`);
      const key = `${contractId}.${method}`;
      if (key in overrides) {
        const v = overrides[key];
        if (v instanceof Error) throw v;
        return { value: v as T, cpuInstructions: 1 };
      }
      if (method === "health") return { value: fx as T, cpuInstructions: 1 };
      if (method === "get_stats") return { value: { total_invoices: 15, funded_invoices: 9, completed_invoices: 6, next_invoice_id: "1016" } as T, cpuInstructions: 1 };
      if (method === "get_invoice") {
        const n = calls.filter((c) => c.endsWith("get_invoice")).length;
        return { value: { status: n === 1 ? "Completed" : "Funded", funded_amount: "1" } as T, cpuInstructions: 1 };
      }
      if (method === "verify_assertion" || method === "verify_assertion_preview") return { value: true as T, cpuInstructions: 3_700_000 };
      throw new Error(`unexpected ${key}`);
    },
  };
}

describe("runLiveHeartbeat", () => {
  it("runs 7 read-only checks, passes and fingerprints the run", async () => {
    const c = chain();
    const run = await runLiveHeartbeat({ chain: c, deployment, run: 7, source: "script" });
    expect(run).toMatchObject({ run: 7, source: "script", pass: true, passed: 7, total: 7, xlmSpent: "0", ledger: 6_390_000, protocolVersion: 30 });
    expect(run.checks.map((x) => x.id)).toEqual(["reflector", "second-source", "depeg", "stats", "invoice-1001", "invoice-1003", "secp256r1"]);
    expect(run.passkey?.method).toBe("paidmark-account-factory.verify_assertion");
    expect(run.reflector).toEqual(reflectorSnapshotOf(fx as never));
    expect(run.reflector?.redstone_xlm_usd_e7).toBe("1136700");
    expect(run.reflector?.chainlink_eur_usd_e7).toBe("10682000");
    expect(run.checks[1]!.value).toContain("EUR 7 bps, XLM 11 bps, USDC 0 bps (limit 200 bps)");
    expect(run.reflectorFingerprint).toBe(await reflectorFingerprint(reflectorSnapshotOf(fx as never)));
    expect(await verifyHeartbeatRun(run)).toBe(true);
    expect(c.calls).toContain("CFACTORY.verify_assertion");
  });

  it("uses verify_assertion_preview on the demo payer account when its passkey is available", async () => {
    const c = chain();
    const passkey = await createSoftwarePasskey("paidmark.local");
    const run = await runLiveHeartbeat({ chain: c, deployment, run: 1, source: "api", passkey: { account: "CDEMOPAYER", passkey } });
    expect(run.passkey).toMatchObject({ method: "paidmark-passkey-account.verify_assertion_preview", contractId: "CDEMOPAYER", verified: true });
    expect(c.calls).toContain("CDEMOPAYER.verify_assertion_preview");
    expect(run.pass).toBe(true);
  });

  it("fails the run, without throwing, on a stale oracle, a depeg, a wrong invoice status or a contract error", async () => {
    const c = chain({
      "CFX.health": { ...fx, stale: true, usdc_depeg_healthy: false, diverged: true },
      "CFACTORY.verify_assertion": new PaidmarkContractError("HostError: Error(Contract, #26)"),
    });
    const run = await runLiveHeartbeat({ chain: c, deployment, run: 2, source: "script", invoices: [{ id: 1001, statuses: ["Refunded"] }] });
    expect(run.pass).toBe(false);
    const failed = run.checks.filter((x) => !x.pass).map((x) => x.id);
    expect(failed).toEqual(["reflector", "second-source", "depeg", "invoice-1001", "secp256r1"]);
    expect(run.checks.find((x) => x.id === "secp256r1")?.value).toBe("RpIdMismatch");
    expect(await verifyHeartbeatRun(run)).toBe(true);
  });
});
