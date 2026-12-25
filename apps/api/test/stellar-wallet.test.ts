import { describe, expect, it } from "vitest";
import { Keypair, type Deployment } from "@paidmark/sdk";
import { LiveService } from "../src/service.js";
import { HttpError } from "../src/types.js";

/** A classic `G...` account pays and approves with the signature of its wallet extension. */

const ESCROW = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const DUE = 23_100_000n;

const deployment = {
  networkPassphrase: "Test SDF Network ; September 2015",
  rpcUrl: "https://soroban-testnet.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
  contracts: { fxGuard: { contractId: ESCROW }, accountFactory: { contractId: ESCROW }, escrow: { contractId: ESCROW }, passkeyAccount: { wasmHash: "00" } },
  references: { nativeXlmSac: XLM_SAC, usdcSac: USDC_SAC },
  accounts: {},
  invoices: [],
  proofs: [],
} as unknown as Deployment;

function harness(over: { status?: string; payer?: string | null; held?: bigint | null; pay?: "XLM" | "USDC"; line?: bigint | null } = {}) {
  const o = { status: "Draft", payer: null as string | null, held: DUE as bigint | null, pay: "USDC" as const, line: null as bigint | null, ...over };
  const external = Keypair.random();
  const svc = new LiveService({
    deployment,
    sponsorSecret: Keypair.random().secret(),
    channelSecret: Keypair.random().secret(),
    arbiterSecret: Keypair.random().secret(),
    externalPayerSecret: external.secret(),
    log: () => undefined,
  });
  const effects: string[] = [];
  const completed: unknown[] = [];
  const payload = new Uint8Array(32).fill(5);
  const result = { hash: "ab".repeat(32), ledger: 1, returnValue: { funded_amount: DUE.toString(), funding_method: "DepositBox", locked_fx_rate_e7: "1" }, explorerUrl: "x" };
  Object.assign(svc.chain as unknown as Record<string, unknown>, {
    read: async (_c: string, method: string) => {
      if (method === "get_signer") throw new Error("not a passkey account");
      if (method === "quote_invoice") return { value: { pay_amount_stroops: DUE.toString() } };
      return {
        value: {
          id: "7", status: o.status, payer: o.payer, invoice_currency: "EUR", invoice_amount_e7: "20000000", pay_symbol: o.pay, also_accepts: [], dates: { early_until: "0", early_bps: 0, due_ts: "0", late_bps: 0 }, pay_token: o.pay === "USDC" ? USDC_SAC : XLM_SAC,
          milestones: [{ label: "a", bps: 10_000 }], released: [false], splits: [], max_slippage_bps: 150, quoted_pay_amount_stroops: DUE.toString(), expiry_ts: "4000000000",
        },
      };
    },
    tokenBalance: async () => {
      if (o.held === null) throw new Error("trustline entry is missing for account");
      return o.held;
    },
    prepareInvoke: async (opts: { method: string }, signer: string) => {
      effects.push(`prepare:${opts.method}`);
      return { opts, payload, preimageXdr: "cHJl", validUntil: 9, signerAddress: signer };
    },
    completeInvoke: async (_p: unknown, sig: unknown) => {
      completed.push(sig);
      return result;
    },
    transfer: async (token: string) => {
      effects.push(`transfer:${token === USDC_SAC ? "USDC" : "XLM"}`);
      return result;
    },
  });
  Object.assign(svc as unknown as Record<string, unknown>, {
    ensureExternalWallet: async () => external,
    xlmBalance: async () => 100_000_000n,
    creditLine: async () => o.line,
    submitClassic: async () => {
      effects.push("changeTrust");
      return "cd".repeat(32);
    },
    ensureSettlementFunds: async (_h: string, _i: unknown, amount: () => bigint) => {
      effects.push(`usdc:${amount()}`);
      return null;
    },
    relay: async (_c: string, method: string) => {
      effects.push(`relay:${method}`);
      return result;
    },
  });
  return { svc, effects, completed, payload, external };
}

const codeOf = (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => (e instanceof HttpError ? e.code : String(e)));
const signatureOf = (k: Keypair, payload: Uint8Array) => ({ walletSignatureBase64: Buffer.from(k.sign(Buffer.from(payload))).toString("base64") });

describe("payments and approvals from a classic Stellar wallet", () => {
  it("prepares the deposit for a G... payer and submits it with the wallet's signature", async () => {
    const payer = Keypair.random();
    const h = harness();
    const prep = await h.svc.fundPrepare(7, payer.publicKey());
    expect(prep).toMatchObject({ signer: payer.publicKey(), authPreimageXdr: "cHJl", amountStroops: DUE.toString() });
    // The demo sponsor never tops up a classic account.
    expect(h.effects).toEqual(["prepare:deposit_for_invoice"]);
    const r = await h.svc.submitPrepared(prep.requestId, signatureOf(payer, h.payload));
    expect(r).toMatchObject({ action: "fund", signedBy: "wallet" });
    expect(h.completed).toEqual([{ ed25519Signature: new Uint8Array(payer.sign(Buffer.from(h.payload))) }]);
  });

  it("refuses another key's signature or a passkey assertion, and keeps the request open for the right one", async () => {
    const payer = Keypair.random();
    const h = harness();
    const { requestId } = await h.svc.fundPrepare(7, payer.publicKey());
    expect(await codeOf(h.svc.submitPrepared(requestId, signatureOf(Keypair.random(), h.payload)))).toBe("SignatureMismatch");
    expect(await codeOf(h.svc.submitPrepared(requestId, { signatureHex64: "00".repeat(64), authenticatorDataHex: "00".repeat(37), clientDataJsonBase64: "e30" }))).toBe("SignatureKindMismatch");
    expect(h.completed).toEqual([]);
    expect(await codeOf(h.svc.submitPrepared(requestId, signatureOf(payer, h.payload)))).toBe("resolved");
    expect(await codeOf(h.svc.submitPrepared(requestId, signatureOf(payer, h.payload)))).toBe("RequestExpired");
  });

  it("says what is missing when the account holds too little or has no trustline", async () => {
    const payer = Keypair.random().publicKey();
    const poor = harness({ held: 1n }).svc.fundPrepare(7, payer);
    await expect(poor).rejects.toThrow("faucet.circle.com");
    expect(await codeOf(harness({ held: null }).svc.fundPrepare(7, payer))).toBe("InsufficientFunds");
    await expect(harness({ held: 0n, pay: "XLM" as never }).svc.fundPrepare(7, payer)).rejects.toThrow("Friendbot");
  });

  it("prepares a milestone approval for the G... payer", async () => {
    const payer = Keypair.random().publicKey();
    const h = harness({ status: "Funded", payer });
    expect(await h.svc.releasePrepare(7, 0)).toMatchObject({ signer: payer, authPreimageXdr: "cHJl" });
    expect(h.effects).toEqual(["prepare:release_milestone"]);
  });

  it("the demo wallet pays a USDC invoice: trustline once, then USDC to its own deposit address", async () => {
    const h = harness();
    const r = await h.svc.fundFromBox(7, { mode: "demo-wallet" });
    expect(r).toMatchObject({ payer: h.external.publicKey(), transfer: { amountStroops: DUE.toString(), memo: null } });
    expect(h.effects.slice(0, 4)).toEqual(["changeTrust", `usdc:${DUE}`, "transfer:USDC", "relay:fund_from_box"]);
    const again = harness({ line: 0n });
    await again.svc.fundFromBox(7, { mode: "demo-wallet" });
    expect(again.effects).not.toContain("changeTrust");
  });
});
