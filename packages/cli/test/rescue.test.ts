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

const chain = {
  networkPassphrase: TESTNET.networkPassphrase,
  server: { getAccount: async () => ({}) },
  tokenBalance: async (t: string) => (t === TESTNET.nativeSac ? 3_000_000_000n : 0n),
  read: async (_c: string, m: string) => ({ value: m === "get_signer" ? { credential_id: "01", guardian: key.address, rp_id_hash: null, rotation_count: 0 } : null }),
  invoke: async (o: { method: string }) => ({ hash: "aa", explorerUrl: `https://stellar.expert/${o.method}` }),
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
    expect(r.text).toMatch(/New key {2}https:\/\/stellar\.expert\/rotate_passkey[\s\S]*Sent {5}300\.0000000 XLM/);
    expect(r.text).not.toContain(key.secret);
  });

  it("says that a code works on the website only", async () => {
    expect(await run(code, key.address)).toMatchObject({ ok: false, text: expect.stringContaining("works on the website only") });
    await expect(run(undefined)).rejects.toThrow(/usage: paidmark rescue/);
  });
});
