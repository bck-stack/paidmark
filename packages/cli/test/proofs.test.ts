import { describe, expect, it } from "vitest";
import type { Deployment, LedgerTransaction } from "@paidmark/sdk";
import { cmdProofs } from "../src/proof-check.js";

const ESCROW = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const deployment = {
  contracts: { escrow: { contractId: ESCROW }, fxGuard: { contractId: "C1" }, accountFactory: { contractId: "C2" } },
  proofs: [{ step: 7, title: "paidmark-escrow.release_milestone #1001", txHash: "aa".repeat(32), ledger: 50, feeBumped: true, invoiceId: 1001 }],
} as unknown as Deployment;
const tx: LedgerTransaction = { successful: true, ledger: 50, feeBumped: true, call: { contract: ESCROW, fn: "release_milestone", firstU64: 1001n } };

const run = async (answer: LedgerTransaction, json = false) => {
  const lines: string[] = [];
  return { ok: await cmdProofs(async () => answer, deployment, (l) => lines.push(l), json), lines };
};

describe("paidmark proofs", () => {
  it("prints one line per proof and the verdict", async () => {
    const { ok, lines } = await run(tx);
    expect(ok).toBe(true);
    expect(lines[0]).toMatch(/^ok +#7 +paidmark-escrow\.release_milestone/);
    expect(lines.at(-1)).toBe("The ledger confirms all 1 proofs (1 transactions).");
  });

  it("names the mismatch and fails", async () => {
    const { ok, lines } = await run({ ...tx, ledger: 51 });
    expect(ok).toBe(false);
    expect(lines.join("\n")).toMatch(/MISMATCH #7[\s\S]*recorded ledger 50, really 51[\s\S]*1 of 1 proofs do not match/);
  });

  it("prints JSON for scripts", async () => {
    expect(JSON.parse((await run(tx, true)).lines[0]!)).toMatchObject({ ok: true, checks: [{ step: 7, problems: [] }] });
  });
});
