import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TESTNET, newRecoveryKey, recoveryFileText, type PaidmarkStellar, type RecoveryFile } from "@paidmark/sdk";
import { afterAll, describe, expect, it } from "vitest";
import { cmdRescue } from "../src/rescue.js";

const dir = mkdtempSync(join(tmpdir(), "paidmark-rescue-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const key = newRecoveryKey();
const base = { kind: "paidmark-recovery", version: 1, networkPassphrase: TESTNET.networkPassphrase, account: TESTNET.reflectorOracle, rpId: "paidmark.local", createdAt: "" } as const;
const save = (name: string, f: RecoveryFile) => {
  const path = join(dir, name);
  writeFileSync(path, recoveryFileText(f));
  return path;
};
const own = save("own.json", { ...base, recoveryKey: key.secret });
const code = save("code.json", { ...base, recoveryCode: "ab".repeat(16) });

/** The account's waiting time, and the key that was proposed for it. */
let delay = 0;
let readyAt: number | null = null;
const chain = {
  networkPassphrase: TESTNET.networkPassphrase,
  server: { getAccount: async () => ({}) },
  tokenBalance: async (t: string) => (t === TESTNET.nativeSac ? 3_000_000_000n : 0n),
  read: async (_c: string, m: string) => ({
    value:
      m === "get_signer"
        ? { credential_id: "01", public_key: `04${"11".repeat(64)}`, guardian: key.address, recovery_delay_secs: delay, rp_id_hash: null, rotation_count: 0 }
        : m === "get_recovery" && readyAt !== null
          ? { public_key: "04", ready_at: String(readyAt) }
          : null,
  }),
  invoke: async (o: { method: string }) => ({ hash: "aa", explorerUrl: `https://stellar.expert/${o.method}`, returnValue: o.method === "propose_recovery" ? String(Math.floor(Date.now() / 1000) + delay) : null }),
} as unknown as PaidmarkStellar;

const run = async (path: string | undefined, to?: string) => {
  const lines: string[] = [];
  return { ok: await cmdRescue(chain, path, to, (l) => lines.push(l)), text: lines.join("\n") };
};

describe("paidmark rescue", () => {
  it("only looks without --to", async () => {
    const r = await run(own);
    expect(r.ok).toBe(true);
    expect(r.text).toContain("300.0000000 XLM");
    expect(r.text).toContain("Add --to");
    expect(r.text).not.toContain(key.secret);
  });

  it("moves the money with --to and never prints the key", async () => {
    const r = await run(own, key.address);
    expect(r.ok).toBe(true);
    expect(r.text).toMatch(/New key {2}https:\/\/stellar\.expert\/propose_recovery\nNew key {2}https:\/\/stellar\.expert\/finish_recovery[\s\S]*Sent {5}300\.0000000 XLM/);
    expect(r.text).not.toContain(key.secret);
  });

  it("says when to come back on an account with a waiting time", async () => {
    delay = 172_800;
    try {
      expect((await run(own)).text).toContain("waits 2 days");
      const r = await run(own, key.address);
      expect(r.text).toMatch(/takes over at 20\d\d-.*Run the same command after that/);
      expect(r.text).not.toContain("Sent");
      readyAt = 1_800_000_000;
      expect((await run(own)).text).toContain("2027-01-15T08:00:00Z");
    } finally {
      delay = 0;
      readyAt = null;
    }
  });

  it("says that a code works on the website only", async () => {
    expect(await run(code, key.address)).toMatchObject({ ok: false, text: expect.stringContaining("works on the website only") });
    await expect(run(undefined)).rejects.toThrow(/usage: paidmark rescue/);
  });
});
