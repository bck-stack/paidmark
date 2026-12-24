import { describe, expect, it } from "vitest";
import { Keypair } from "@paidmark/sdk";
import { readFileSync } from "node:fs";
import { LiveService } from "../src/service.js";

const deployment = JSON.parse(readFileSync(new URL("../../../deployments/testnet.json", import.meta.url), "utf8"));

function harness(sponsorEurc: bigint) {
  const log: string[] = [];
  const svc = new LiveService({ deployment, sponsorSecret: Keypair.random().secret(), channelSecret: Keypair.random().secret(), arbiterSecret: Keypair.random().secret(), log: (l: string) => log.push(l) });
  const sponsor = (svc as unknown as { sponsor: Keypair }).sponsor.publicKey();
  const collections: number[] = [];
  let held = sponsorEurc;
  let fail = false;
  Object.assign(svc as unknown as Record<string, unknown>, {
    creditLine: async (account: string) => (account === sponsor ? held : 20_000_000n),
    submitClassic: async (_source: Keypair, _build: unknown, coSigners: Keypair[]) => {
      await new Promise((r) => setTimeout(r, 5));
      if (fail) throw new Error("fetch failed");
      collections.push(coSigners.length);
      held += 20_000_000n * BigInt(coSigners.length);
      return "ab".repeat(32);
    },
  });
  return { svc, log, collections, held: () => held, failing: (v: boolean) => (fail = v) };
}

describe("the demo's EURC stock", () => {
  it("is collected before a visitor needs it, once at a time", async () => {
    const h = harness(7_600_000n);
    await Promise.all([h.svc.keepEurcReady(), h.svc.keepEurcReady(), h.svc.keepEurcReady()]);
    expect(h.collections).toHaveLength(1);
    expect(h.held()).toBeGreaterThan(20_000_000n);
  });

  it("is left alone while it is high enough", async () => {
    const h = harness(60_000_000n);
    await h.svc.keepEurcReady();
    expect(h.collections).toHaveLength(0);
  });

  it("reports a failed collection without throwing and tries again next time", async () => {
    const h = harness(0n);
    h.failing(true);
    await h.svc.keepEurcReady();
    expect(h.log.join()).toContain("not collected yet: fetch failed");
    h.failing(false);
    await h.svc.keepEurcReady();
    expect(h.collections).toHaveLength(1);
  });
});
