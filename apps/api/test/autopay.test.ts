import { describe, expect, it } from "vitest";
import { PaidmarkContractError } from "@paidmark/sdk";
import { Autopay, type AutopayBackend } from "../src/autopay.js";
import { MemoryStore } from "../src/delivery.js";
import { HttpError } from "../src/types.js";

const C = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";
const SIG = {} as never;

function harness(store = new MemoryStore()) {
  const chain = { balance: 0n, inBox: 0n, ledger: 100, payable: true, transferError: null as Error | null, fundError: null as Error | null };
  const done: string[] = [];
  const backend: AutopayBackend = {
    autopayDraft: async () => ({ amountStroops: "50", entryXdr: "unsigned", payloadHex: "aa", validUntilLedger: 200 }),
    autopaySign: async () => "signed",
    autopayCheck: async () => ({ balance: chain.balance, inBox: chain.inBox, ledger: chain.ledger, payable: chain.payable }),
    autopayTransfer: async (o) => {
      if (chain.transferError) throw chain.transferError;
      done.push(`transfer ${o.amountStroops} with ${o.entryXdr}`);
      chain.balance -= 50n;
      chain.inBox += 50n;
      return "t1";
    },
    fundFromBox: async (id, i) => {
      if (chain.fundError) throw chain.fundError;
      done.push(`fund ${id} ${i.mode}`);
      return { invoiceId: id, txHash: "f1" } as never;
    },
  };
  const funded: number[] = [];
  const autopay = new Autopay(backend, store, (r) => funded.push(r.invoiceId));
  const order = async () => {
    const p = await autopay.prepare(7, C);
    expect(p).toMatchObject({ challengeHex32: "aa", amountStroops: "50", validUntilLedger: 200 });
    return autopay.submit(7, p.requestId, SIG);
  };
  return { chain, done, funded, autopay, order, store };
}

describe("a payment signed before the money is there", () => {
  it("waits, then pays once when the balance covers it, and forgets the signature", async () => {
    const h = harness();
    expect(await h.order()).toMatchObject({ status: "waiting", balanceStroops: "0" });
    h.chain.balance = 49n;
    await h.autopay.sweep();
    expect(h.done).toEqual([]);
    h.chain.balance = 60n;
    // The page and the background sweep ask at the same moment.
    await Promise.all([h.autopay.sweep(), h.autopay.status(7, C)]);
    await h.autopay.sweep();
    expect(h.done).toEqual(["transfer 50 with signed", "fund 7 already-sent"]);
    expect(h.funded).toEqual([7]);
    expect(await h.autopay.status(7, C)).toMatchObject({ status: "paid", txHash: "f1", transferTxHash: "t1" });
    expect(JSON.stringify(await h.store.list("autopay/"))).not.toContain("signed\"");
  });

  it("survives a restart, also between the transfer and the funding", async () => {
    const first = harness();
    await first.order();
    first.chain.balance = 50n;
    first.chain.fundError = new Error("RPC busy");
    expect(await first.autopay.status(7, C)).toMatchObject({ status: "waiting", transferTxHash: "t1" });

    const second = harness(first.store);
    expect(await second.autopay.load()).toBe(1);
    second.chain.inBox = 50n;
    await second.autopay.sweep();
    expect(second.done).toEqual(["fund 7 already-sent"]);
  });

  it("ends when the contracts refuse, the day is over or the invoice is closed", async () => {
    const refused = harness();
    await refused.order();
    refused.chain.balance = 50n;
    refused.chain.transferError = new PaidmarkContractError("HostError: Error(Contract, #9)");
    expect((await refused.autopay.status(7, C))!.status).toBe("failed");

    const late = harness();
    await late.order();
    late.chain.ledger = 201;
    expect((await late.autopay.status(7, C))!.status).toBe("expired");

    const closed = harness();
    await closed.order();
    closed.chain.payable = false;
    closed.chain.balance = 50n;
    expect((await closed.autopay.status(7, C))!.status).toBe("closed");
    expect([...refused.done, ...late.done, ...closed.done]).toEqual([]);
  });

  it("accepts a request id once and only for its invoice", async () => {
    const h = harness();
    const p = await h.autopay.prepare(7, C);
    await expect(h.autopay.submit(8, p.requestId, SIG)).rejects.toBeInstanceOf(HttpError);
    await h.autopay.submit(7, p.requestId, SIG);
    await expect(h.autopay.submit(7, p.requestId, SIG)).rejects.toBeInstanceOf(HttpError);
    expect(await h.autopay.status(9, C)).toBeNull();
  });
});
