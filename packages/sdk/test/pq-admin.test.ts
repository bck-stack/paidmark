import { describe, expect, it } from "vitest";
import {
  MLDSA65_PUBLIC_KEY_BYTES,
  MLDSA65_SIGNATURE_BYTES,
  PAIDMARK_PQ_ADMIN_MAX_TIMELOCK_SECS,
  PAIDMARK_PQ_ADMIN_MIN_TIMELOCK_SECS,
  isPqProposalReady,
  validatePqTimelockSecs,
} from "../src/index.js";

describe("paidmark-pq-admin SDK helpers", () => {
  it("matches FIPS 204 ML-DSA-65 sizes and the 48-hour minimum timelock", () => {
    expect(MLDSA65_PUBLIC_KEY_BYTES).toBe(1952);
    expect(MLDSA65_SIGNATURE_BYTES).toBe(3309);
    expect(PAIDMARK_PQ_ADMIN_MIN_TIMELOCK_SECS).toBe(172_800);
    expect(validatePqTimelockSecs(PAIDMARK_PQ_ADMIN_MIN_TIMELOCK_SECS - 1)).toContain("48 hours");
    expect(validatePqTimelockSecs(PAIDMARK_PQ_ADMIN_MIN_TIMELOCK_SECS)).toBeNull();
    expect(validatePqTimelockSecs(PAIDMARK_PQ_ADMIN_MAX_TIMELOCK_SECS + 1)).toContain("30 days");
  });

  it("reports a proposal ready only after readyAt when uncancelled and unexecuted", () => {
    const base = {
      id: 1n,
      target: "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2",
      fnName: "set_arbiter",
      readyAt: 1_800_172_800,
      executed: false,
      cancelled: false,
    };
    expect(isPqProposalReady(base, base.readyAt - 1)).toBe(false);
    expect(isPqProposalReady(base, base.readyAt)).toBe(true);
    expect(isPqProposalReady({ ...base, cancelled: true }, base.readyAt + 100)).toBe(false);
    expect(isPqProposalReady({ ...base, executed: true }, base.readyAt + 100)).toBe(false);
  });
});
