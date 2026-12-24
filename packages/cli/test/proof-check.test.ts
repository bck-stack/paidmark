import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { Deployment } from "@paidmark/sdk";
import { Account, Contract, Keypair, TransactionBuilder, nativeToScVal } from "@stellar/stellar-sdk";
import { calledFunction, checkProofs, cmdProofs, horizonReader, type ReadTransaction } from "../src/proof-check.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const ESCROW = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const FX = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const FACTORY = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63";
const signer = Keypair.random();

function envelope(contract: string, fn: string, invoiceId: number, bumped = true): string {
  const inner = new TransactionBuilder(new Account(signer.publicKey(), "1"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(contract).call(fn, nativeToScVal(BigInt(invoiceId), { type: "u64" })))
    .setTimeout(0)
    .build();
  inner.sign(signer);
  return (bumped ? TransactionBuilder.buildFeeBumpTransaction(signer, "200", inner, PASSPHRASE) : inner).toXdr("base64");
}

const MAIN = "aa".repeat(32);
const RELATED = "bb".repeat(32);
const deployment = {
  networkPassphrase: PASSPHRASE,
  contracts: { escrow: { contractId: ESCROW }, fxGuard: { contractId: FX }, accountFactory: { contractId: FACTORY } },
  proofs: [
    {
      step: 7,
      title: "paidmark-escrow.release_milestone #1001 milestone 1",
      txHash: MAIN,
      ledger: 50,
      feeBumped: true,
      invoiceId: 1001,
      relatedTxs: [{ label: "deposit_for_invoice (payer)", txHash: RELATED }, { label: "anchor deposit", txHash: RELATED }],
    },
  ],
} as unknown as Deployment;

const good = {
  [MAIN]: { successful: true, ledger: 50, envelope_xdr: envelope(ESCROW, "release_milestone", 1001) },
  [RELATED]: { successful: true, ledger: 49, envelope_xdr: envelope(ESCROW, "deposit_for_invoice", 1001, false) },
};
const reader =
  (over: Partial<Record<string, Partial<(typeof good)[string]>>> = {}): ReadTransaction =>
  async (hash) => ({ ...good[hash]!, ...over[hash] });

describe("proofs", () => {
  it("reads the contract, the function and the fee bump from the envelope", () => {
    expect(calledFunction(good[MAIN]!.envelope_xdr, PASSPHRASE)).toEqual({ contract: ESCROW, fn: "release_milestone", firstArg: 1001n, feeBumped: true });
    expect(calledFunction(good[RELATED]!.envelope_xdr, PASSPHRASE)?.feeBumped).toBe(false);
  });

  it("confirms a proof that the ledger has as recorded", async () => {
    const lines: string[] = [];
    expect(await cmdProofs(reader(), deployment, (l) => lines.push(l))).toBe(true);
    expect(lines[0]).toContain("paidmark-escrow.release_milestone");
    expect(lines.at(-1)).toBe("The ledger confirms all 1 proofs (3 transactions).");
  });

  it.each([
    ["a failed transaction", { [MAIN]: { successful: false } }, /failed on the ledger/],
    ["another ledger", { [MAIN]: { ledger: 51 } }, /recorded ledger 50, really 51/],
    ["another function", { [MAIN]: { envelope_xdr: envelope(ESCROW, "refund_box", 1001) } }, /recorded as release_milestone, really refund_box/],
    ["another contract", { [MAIN]: { envelope_xdr: envelope(FX, "release_milestone", 1001) } }, /not paidmark-escrow/],
    ["another invoice", { [MAIN]: { envelope_xdr: envelope(ESCROW, "release_milestone", 1002) } }, /recorded for invoice 1001, really 1002/],
    ["a missing fee bump", { [MAIN]: { envelope_xdr: envelope(ESCROW, "release_milestone", 1001, false) } }, /fee bump/],
    ["a related step that did something else", { [RELATED]: { envelope_xdr: envelope(ESCROW, "cancel_invoice", 1001) } }, /really called cancel_invoice/],
  ])("reports %s", async (_what, over, message) => {
    const [check] = await checkProofs(reader(over), deployment);
    expect(check!.problems.join("; ")).toMatch(message);
    expect(await cmdProofs(reader(over), deployment, () => {})).toBe(false);
  });

  it("retries an outage and reports a hash that does not exist", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(new Response(JSON.stringify(good[MAIN])));
    vi.stubGlobal("fetch", fetchMock);
    const answer = horizonReader("https://horizon.test")(MAIN);
    await vi.runAllTimersAsync();
    expect((await answer).ledger).toBe(50);
    fetchMock.mockResolvedValue(new Response("{}", { status: 404 }));
    await expect(horizonReader("https://horizon.test")(MAIN)).rejects.toThrow("not on the ledger");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("can check every proof in the repository: each title names a function or a plain transfer", () => {
    const d = JSON.parse(readFileSync(new URL("../../../deployments/testnet.json", import.meta.url), "utf8")) as Deployment;
    expect(d.proofs.map((p) => p.step)).toEqual(d.proofs.map((_, i) => i + 1));
    for (const p of d.proofs) expect(p.title).toMatch(/^paidmark-[a-z-]+\.[a-z_]+|token\.transfer/);
  });
});
