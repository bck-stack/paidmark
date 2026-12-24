import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Address, nativeToScVal } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkCode, checkProofs, horizonReader, type LedgerTransaction, type ReadTransaction, type RecordedProofs } from "../src/proof-check.js";

const ESCROW = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const FX = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const FACTORY = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63";
const MAIN = "aa".repeat(32);
const RELATED = "bb".repeat(32);

const recorded = {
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
} as unknown as RecordedProofs;

const call = (fn: string, contract = ESCROW, firstU64: bigint | null = 1001n): LedgerTransaction["call"] => ({ contract, fn, firstU64 });
const good: Record<string, LedgerTransaction> = {
  [MAIN]: { successful: true, ledger: 50, feeBumped: true, call: call("release_milestone") },
  [RELATED]: { successful: true, ledger: 49, feeBumped: false, call: call("deposit_for_invoice") },
};
const reader =
  (over: Record<string, Partial<LedgerTransaction>> = {}): ReadTransaction =>
  async (hash) => ({ ...good[hash]!, ...over[hash] });

/** A Horizon operation as the server sends it, with arguments encoded by the Stellar SDK. */
const horizonOperation = (over: Record<string, unknown> = {}) => ({
  type: "invoke_host_function",
  function: "HostFunctionTypeHostFunctionTypeInvokeContract",
  parameters: [Address.fromString(ESCROW).toScVal(), nativeToScVal("release_milestone", { type: "symbol" }), nativeToScVal(1001n, { type: "u64" })].map((v) => ({ value: v.toXdr("base64") })),
  transaction: { successful: true, ledger: 50, fee_bump_transaction: { hash: MAIN } },
  ...over,
});
const page = (op: unknown) => Response.json({ _embedded: { records: op ? [op] : [] } });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("proof check", () => {
  it("confirms a proof that the ledger has as recorded", async () => {
    const seen: number[] = [];
    const [check] = await checkProofs(reader(), recorded, (c) => seen.push(c.step));
    expect(check).toEqual({ step: 7, txHash: MAIN, call: "paidmark-escrow.release_milestone", transactions: 3, problems: [], unanswered: false });
    expect(seen).toEqual([7]);
  });

  it.each([
    ["a failed transaction", { [MAIN]: { successful: false } }, /failed on the ledger/],
    ["another ledger", { [MAIN]: { ledger: 51 } }, /recorded ledger 50, really 51/],
    ["another function", { [MAIN]: { call: call("refund_box") } }, /recorded as release_milestone, really refund_box/],
    ["another contract", { [MAIN]: { call: call("release_milestone", FX) } }, /not paidmark-escrow/],
    ["another invoice", { [MAIN]: { call: call("release_milestone", ESCROW, 1002n) } }, /recorded for invoice 1001, really 1002/],
    ["no contract call at all", { [MAIN]: { call: null } }, /really no contract call/],
    ["a missing fee bump", { [MAIN]: { feeBumped: false } }, /fee bump/],
    ["a related step that did something else", { [RELATED]: { call: call("cancel_invoice") } }, /really called cancel_invoice/],
  ])("reports %s", async (_what, over, message) => {
    const [check] = await checkProofs(reader(over), recorded);
    expect(check!.problems.join("; ")).toMatch(message);
    expect(check!.unanswered).toBe(false);
  });

  it("tells a server that does not answer from a proof that does not exist", async () => {
    const failing = (message: string) => checkProofs(async () => Promise.reject(new Error(message)), recorded);
    expect((await failing("Horizon answered HTTP 503"))[0]).toMatchObject({ unanswered: true });
    const [missing] = await failing("not on the ledger");
    expect(missing!.unanswered).toBe(false);
    expect(missing!.problems[0]).toBe("the transaction: not on the ledger");
  });

  it("can check every proof in the repository: each title names a function or a plain transfer", () => {
    const d = JSON.parse(readFileSync(new URL("../../../deployments/testnet.json", import.meta.url), "utf8")) as RecordedProofs;
    expect(d.proofs.map((p) => p.step)).toEqual(d.proofs.map((_, i) => i + 1));
    for (const p of d.proofs) expect(p.title).toMatch(/^paidmark-[a-z-]+\.[a-z_]+|token\.transfer/);
  });
});

describe("Horizon reader", () => {
  const read = horizonReader("https://horizon.test");

  it("decodes contract, function, invoice number and fee bump", async () => {
    const fetchMock = vi.fn().mockResolvedValue(page(horizonOperation()));
    vi.stubGlobal("fetch", fetchMock);
    expect(await read(MAIN)).toEqual(good[MAIN]);
    expect(fetchMock.mock.calls[0]![0]).toBe(`https://horizon.test/transactions/${MAIN}/operations?join=transactions&limit=1`);
  });

  it("reads a plain transaction, an address argument and a classic payment", async () => {
    const parameters = [Address.fromString(FX).toScVal(), nativeToScVal("claim", { type: "symbol" }), Address.fromString(ESCROW).toScVal()].map((v) => ({ value: v.toXdr("base64") }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(page(horizonOperation({ parameters, transaction: { successful: false, ledger: 9 } }))).mockResolvedValueOnce(page({ type: "payment", transaction: { successful: true, ledger: 8 } })));
    expect(await read(MAIN)).toEqual({ successful: false, ledger: 9, feeBumped: false, call: { contract: FX, fn: "claim", firstU64: null } });
    expect((await read(MAIN)).call).toBeNull();
  });

  it("retries an outage and reports a hash that does not exist", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValueOnce(page(horizonOperation()));
    vi.stubGlobal("fetch", fetchMock);
    const answer = read(MAIN);
    await vi.runAllTimersAsync();
    expect((await answer).ledger).toBe(50);
    fetchMock.mockResolvedValue(new Response("{}", { status: 404 }));
    await expect(read(MAIN)).rejects.toThrow("not on the ledger");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe("code check", () => {
  const code = "0061736d01000000";
  const hash = createHash("sha256").update(Buffer.from(code, "hex")).digest("hex");
  const entries = (over: { code?: string; wasm?: string } = {}) => [
    { dataJson: { contract_code: { hash, code: over.code ?? code } } },
    { dataJson: { contract_data: { contract: ESCROW, val: { contract_instance: { executable: { wasm: over.wasm ?? hash } } } } } },
  ];
  const ask = async (result: unknown) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(result)));
    return checkCode("https://rpc.test", [{ name: "escrow", contractId: ESCROW, wasmHash: hash }]);
  };

  it("hashes the downloaded code and follows the contract to it", async () => {
    expect(await ask({ result: { entries: entries() } })).toEqual([{ name: "escrow", recorded: hash, computed: hash, instance: hash, bytes: 8, ok: true }]);
    const { keys } = JSON.parse((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body as string).params as { keys: string[] };
    expect(Buffer.from(keys[0]!, "base64").toString("hex")).toBe(`00000007${hash}`);
    expect(keys).toHaveLength(2);
  });

  it.each([
    ["changed code", entries({ code: "0061736d01000001" })],
    ["a contract upgraded to other code", entries({ wasm: "cc".repeat(32) })],
    ["code that is gone", entries().slice(1)],
  ])("rejects %s", async (_what, list) => {
    expect((await ask({ result: { entries: list } }))[0]!.ok).toBe(false);
  });

  it("fails loudly when the server gives no result", async () => {
    await expect(ask({ error: { message: "try later" } })).rejects.toThrow("Stellar RPC: try later");
  });
});
