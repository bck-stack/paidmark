import { describe, expect, it } from "vitest";
import { Keypair, PaidmarkContractError, type Deployment } from "@paidmark/sdk";
import { LiveService } from "../src/service.js";
import { HttpError } from "../src/types.js";

const C = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";
const TAX = Keypair.random().publicKey();
const OPS = Keypair.random().publicKey();

function harness(refusal: string | null) {
  const svc = new LiveService({
    deployment: {
      networkPassphrase: "Test SDF Network ; September 2015",
      rpcUrl: "https://soroban-testnet.stellar.org",
      horizonUrl: "https://horizon-testnet.stellar.org",
      contracts: { fxGuard: { contractId: C }, accountFactory: { contractId: C }, escrow: { contractId: C }, passkeyAccount: { wasmHash: "00" } },
      references: { nativeXlmSac: C },
      accounts: {},
      invoices: [],
      proofs: [],
    } as unknown as Deployment,
    sponsorSecret: Keypair.random().secret(),
    channelSecret: Keypair.random().secret(),
    arbiterSecret: Keypair.random().secret(),
    log: () => undefined,
  });
  const submitted: { method: string; signers: string[] }[] = [];
  (svc.chain as unknown as Record<string, unknown>).read = async (_c: string, method: string) => {
    if (method === "get_invoice") {
      return { value: { id: "7", status: "PartiallyReleased", pay_symbol: "USDC", pay_token: C, splits: [{ recipient: TAX, bps: 2_000 }, { recipient: OPS, bps: 8_000 }] } };
    }
    if (method === "claim_held_share" && refusal) throw new PaidmarkContractError(refusal);
    return { value: "10" };
  };
  (svc as unknown as Record<string, unknown>).relay = async (_c: string, method: string, _args: unknown, signers: object) => {
    submitted.push({ method, signers: Object.keys(signers) });
    return { hash: "ab".repeat(32), ledger: 1, returnValue: "10", cpuInstructions: 9, checkAuthCpuInstructions: 0, feeBumped: true, feeSource: "G", feeChargedStroops: 100, explorerUrl: "x" };
  };
  return { svc, submitted };
}

const failure = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (x: unknown) => x);
  return e instanceof HttpError ? [e.status, e.code, e.message] : e;
};

describe("a share that waits for its recipient", () => {
  it("is sent on without a signature, only to that recipient", async () => {
    const h = harness(null);
    expect(await h.svc.claimHeldShare(7, TAX)).toMatchObject({ recipient: TAX, paySymbol: "USDC", paidStroops: "10" });
    expect(h.submitted).toEqual([{ method: "claim_held_share", signers: [] }]);
  });

  it("says why it cannot be sent, and sends no transaction", async () => {
    const blocked = harness("HostError: Error(Contract, #13)");
    expect(await failure(blocked.svc.claimHeldShare(7, TAX))).toEqual([422, "RecipientCannotReceive", expect.stringContaining("needs a USDC trustline")]);
    const none = harness("HostError: Error(Contract, #36)");
    expect(await failure(none.svc.claimHeldShare(7, TAX))).toEqual([422, "NothingHeld", expect.stringContaining("nothing is waiting")]);
    expect(await failure(none.svc.claimHeldShare(7, Keypair.random().publicKey()))).toEqual([404, "NothingHeld", expect.any(String)]);
    expect([...blocked.submitted, ...none.submitted]).toEqual([]);
  });
});
