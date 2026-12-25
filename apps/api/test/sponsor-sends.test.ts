import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Keypair, Operation, type TransactionBuilder } from "@paidmark/sdk";
import { LiveService } from "../src/service.js";

const deployment = JSON.parse(readFileSync(new URL("../../../deployments/testnet.json", import.meta.url), "utf8"));
const E7 = 10_000_000n;

type Transaction = ReturnType<TransactionBuilder["build"]>;
type Inner = {
  sponsor: Keypair;
  channel: Keypair;
  lanes: { add(k: Keypair): void };
  chain: Record<string, unknown> & { server: unknown };
  submitClassic(account: Keypair, build: (b: { addOperation(o: unknown): unknown }) => unknown): Promise<string>;
  sendDemoUsdc(holder: string, need: bigint): Promise<string>;
  studio: Record<string, Keypair>;
  collectStudioEurc(): Promise<void>;
};

function harness() {
  const svc = new LiveService({ deployment, sponsorSecret: Keypair.random().secret(), channelSecret: Keypair.random().secret(), arbiterSecret: Keypair.random().secret(), log: () => undefined }) as unknown as Inner;
  const sent: Transaction[] = [];
  svc.chain.server = {
    getAccount: async (id: string) => ({ accountId: () => id, sequenceNumber: () => "1", incrementSequenceNumber: () => undefined }),
    sendTransaction: async (tx: Transaction) => (sent.push(tx), { status: "PENDING" }),
    getTransaction: async () => ({ status: "SUCCESS" }),
  };
  return { svc, sent };
}

describe("what the sponsor pays out", () => {
  it("never makes the fee account the source of a transaction, with or without sending accounts", async () => {
    const { svc, sent } = harness();
    const trust = () => svc.submitClassic(svc.sponsor, (b) => b.addOperation(Operation.bumpSequence({ source: svc.sponsor.publicKey(), bumpTo: "0" })));
    await trust();
    const lane = Keypair.random();
    svc.lanes.add(lane);
    await trust();
    expect(sent.map((t) => t.source)).toEqual([svc.channel.publicKey(), lane.publicKey()]);
    for (const t of sent) {
      expect(t.operations[0]!.source).toBe(svc.sponsor.publicKey());
      expect(t.signatures).toHaveLength(2);
      expect(svc.sponsor.verify(t.hash(), t.signatures[1]!.signature as never)).toBe(true);
    }
  });

  it("signs only for the accounts that act, also when the sponsor just receives", async () => {
    const { svc, sent } = harness();
    const lane = Keypair.random();
    svc.lanes.add(lane);
    const giving = Object.values(svc.studio).slice(0, 2).map((k) => k.publicKey());
    Object.assign(svc, { creditLine: async (id: string) => (id === svc.sponsor.publicKey() ? 0n : giving.includes(id) ? E7 : null) });
    await svc.collectStudioEurc();
    expect(sent).toHaveLength(1);
    const [tx] = sent;
    expect(tx!.source).toBe(lane.publicKey());
    expect(tx!.operations.map((o) => o.source)).toEqual(giving);
    // One more signature than accounts makes the network refuse the whole transaction (txBAD_AUTH_EXTRA).
    expect(tx!.signatures).toHaveLength(3);
    expect(tx!.signatures.some((s) => svc.sponsor.verify(tx!.hash(), s.signature as never))).toBe(false);
  });

  it("counts test money that is still on its way to other visitors", async () => {
    const { svc } = harness();
    const bought: bigint[] = [];
    const from = new Set<string>();
    let going = 0;
    let most = 0;
    for (let i = 0; i < 4; i++) svc.lanes.add(Keypair.random());
    Object.assign(svc, { creditLine: async () => 11n * E7, buyUsdc: async (n: bigint) => void bought.push(n) });
    svc.chain.invoke = async ({ source, contractId, signers }: { source: Keypair; contractId: string; signers: Record<string, unknown> }) => {
      expect(contractId).toBe(deployment.references.usdcSac);
      expect(Object.keys(signers)).toEqual([svc.sponsor.publicKey()]);
      from.add(source.publicKey());
      most = Math.max(most, ++going);
      await new Promise((r) => setTimeout(r, 10));
      going--;
      return { hash: "ab".repeat(32) };
    };
    const send = () => svc.sendDemoUsdc(Keypair.random().publicKey(), 4n * E7);
    await Promise.all([send(), send(), send()]);
    expect(most).toBe(3);
    expect(from.has(svc.sponsor.publicKey())).toBe(false);
    // 11 USDC cover the first two. The third buys what it lacks and the usual 10 on top; another 10 are bought ahead.
    expect(bought).toContain(11n * E7);
    expect(bought).toContain(10n * E7);
  });
});
