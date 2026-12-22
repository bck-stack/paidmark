import { describe, expect, it } from "vitest";
import { Keypair, scv, type Deployment, type xdr } from "@waybill/sdk";
import { RECOVERY_CODE_HEX_LEN, recoveryCodeFor, verifyRecoveryCode } from "../src/guardian.js";
import { LiveService } from "../src/service.js";
import { parseTransferEvent, sumInvoiceTransfers, type ContractEventLike } from "../src/transfers.js";
import { HttpError } from "../src/types.js";
import {
  DEMO_USDC_CAP_STROOPS,
  USDC_PURCHASE_BUFFER_STROOPS,
  amountToStroops,
  boundedSendMax,
  cheapestXlmPath,
  planUsdcPurchase,
  stroopsToAmount,
} from "../src/usdc.js";

const ESCROW = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";
const ACCOUNT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const E7 = 10_000_000n;

const codeOf = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
    return "resolved";
  } catch (e) {
    return e instanceof HttpError ? e.code : String(e);
  }
};

describe("guardian recovery codes", () => {
  const seed = Keypair.random().rawSecretKey();

  it("are 32 hex characters, deterministic and unique per account and seed", () => {
    const a = recoveryCodeFor(seed, ACCOUNT);
    expect(a).toMatch(new RegExp(`^[0-9a-f]{${RECOVERY_CODE_HEX_LEN}}$`));
    expect(recoveryCodeFor(seed, ACCOUNT)).toBe(a);
    expect(recoveryCodeFor(seed, ESCROW)).not.toBe(a);
    expect(recoveryCodeFor(Keypair.random().rawSecretKey(), ACCOUNT)).not.toBe(a);
  });

  it("verify accepts the right code (any case, trimmed) and rejects others", () => {
    const code = recoveryCodeFor(seed, ACCOUNT);
    expect(verifyRecoveryCode(seed, ACCOUNT, code)).toBe(true);
    expect(verifyRecoveryCode(seed, ACCOUNT, ` ${code.toUpperCase()} `)).toBe(true);
    expect(verifyRecoveryCode(seed, ESCROW, code)).toBe(false);
    expect(verifyRecoveryCode(seed, ACCOUNT, code.slice(0, -1))).toBe(false);
    expect(verifyRecoveryCode(seed, ACCOUNT, "")).toBe(false);
    expect(verifyRecoveryCode(seed, ACCOUNT, "0".repeat(32))).toBe(false);
  });
});

describe("live USDC funding plan", () => {
  it("converts Horizon amounts and stroops both ways", () => {
    expect(amountToStroops("25")).toBe(250_000_000n);
    expect(amountToStroops("0.0000001")).toBe(1n);
    expect(amountToStroops("12.5")).toBe(125_000_000n);
    expect(stroopsToAmount(250_000_000n)).toBe("25.0000000");
    expect(stroopsToAmount(1n)).toBe("0.0000001");
    expect(() => amountToStroops("1,000")).toThrow();
    expect(() => stroopsToAmount(-1n)).toThrow();
  });

  it("buys the shortfall plus a 0.5 USDC buffer, never above the 25 USDC cap", () => {
    expect(planUsdcPurchase(0n, 0n)).toBe(0n);
    expect(planUsdcPurchase(10n * E7, 12n * E7)).toBe(0n);
    expect(planUsdcPurchase(10n * E7, 4n * E7)).toBe(6n * E7 + USDC_PURCHASE_BUFFER_STROOPS);
    expect(planUsdcPurchase(DEMO_USDC_CAP_STROOPS, 0n)).toBe(DEMO_USDC_CAP_STROOPS);
    expect(planUsdcPurchase(DEMO_USDC_CAP_STROOPS - 1n, 0n)).toBe(DEMO_USDC_CAP_STROOPS);
  });

  it("refuses a funding above 25 USDC with UsdcDemoCapExceeded (409)", () => {
    try {
      planUsdcPurchase(DEMO_USDC_CAP_STROOPS + 1n, 0n);
      throw new Error("not rejected");
    } catch (e) {
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).status).toBe(409);
      expect((e as HttpError).code).toBe("UsdcDemoCapExceeded");
    }
  });

  it("bounds sendMax at the path quote plus 5%, refusing more than 1,000 XLM", () => {
    expect(boundedSendMax("100")).toBe("105.0000000");
    expect(boundedSendMax("0.0000001")).toBe("0.0000002");
    expect(() => boundedSendMax("990")).toThrow(HttpError);
    expect(() => boundedSendMax("0")).toThrow(HttpError);
  });

  it("picks the cheapest XLM-sourced Horizon path", () => {
    const best = cheapestXlmPath([
      { source_amount: "260.1", source_asset_type: "native", path: [] },
      { source_amount: "10", source_asset_type: "credit_alphanum4", path: [] },
      { source_amount: "248.7", source_asset_type: "native", path: [{ asset_type: "native" }] },
    ]);
    expect(best?.source_amount).toBe("248.7");
    expect(cheapestXlmPath([])).toBeNull();
  });
});

describe("direct W... transfer verification", () => {
  const payer = Keypair.random().publicKey();
  const mallory = Keypair.random().publicKey();
  const mapData = (amount: bigint, muxedId: bigint): xdr.ScVal =>
    scv.struct({ amount: scv.i128(amount), to_muxed_id: scv.u64(muxedId) });
  const ev = (from: string, to: string, value: xdr.ScVal, txHash = "aa"): ContractEventLike => ({
    topic: [scv.symbol("transfer"), scv.address(from), scv.address(to), scv.string("native")],
    value,
    txHash,
    ledger: 10,
  });

  it("parses CAP-67 transfer events with and without to_muxed_id", () => {
    expect(parseTransferEvent(ev(payer, ESCROW, mapData(5n, 1007n)))).toMatchObject({ from: payer, to: ESCROW, amount: 5n, toMuxedId: "1007" });
    expect(parseTransferEvent(ev(payer, ESCROW, scv.i128(9n)))).toMatchObject({ amount: 9n, toMuxedId: null });
    expect(parseTransferEvent({ ...ev(payer, ESCROW, scv.i128(9n)), topic: [scv.symbol("mint"), scv.address(payer), scv.address(ESCROW)] })).toBeNull();
    expect(parseTransferEvent({ ...ev(payer, ESCROW, scv.i128(9n)), topic: [scv.symbol("transfer")] })).toBeNull();
  });

  it("only counts the claimed payer's transfers tagged with this invoice's muxed id", () => {
    const events = [
      ev(payer, ESCROW, mapData(600n, 1007n), "t1"),
      ev(payer, ESCROW, mapData(400n, 1007n), "t2"),
      ev(payer, ESCROW, mapData(999n, 1008n), "other-invoice"),
      ev(payer, ESCROW, scv.i128(999n), "no-muxed-id"),
      ev(mallory, ESCROW, mapData(5_000n, 1007n), "mallory"),
      ev(payer, ACCOUNT, mapData(999n, 1007n), "other-contract"),
    ];
    const s = sumInvoiceTransfers(events, { from: payer, escrow: ESCROW, invoiceId: 1007 });
    expect(s.totalStroops).toBe(1_000n);
    expect(s.txHashes.sort()).toEqual(["t1", "t2"]);
    expect(sumInvoiceTransfers(events, { from: mallory, escrow: ESCROW, invoiceId: 1008 }).totalStroops).toBe(0n);
  });
});

/* ------------------------------------------------------------------ */
/* LiveService with a stubbed chain (no network)                       */
/* ------------------------------------------------------------------ */

const deployment = {
  project: "waybill",
  network: "testnet",
  protocolVersion: 30,
  networkPassphrase: "Test SDF Network ; September 2015",
  rpcUrl: "https://soroban-testnet.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
  contracts: {
    fxGuard: { contractId: ESCROW },
    accountFactory: { contractId: "CCMKHMRFC367TWH7EDCDQD4RP3L5JXOQMSX64LOEGYWJ2JQTKTOBGLPG" },
    escrow: { contractId: ESCROW },
    passkeyAccount: { wasmHash: "00" },
  },
  references: { nativeXlmSac: ACCOUNT, usdcSac: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA" },
  accounts: {},
  invoices: [],
  proofs: [],
} as unknown as Deployment;

interface Relayed {
  contractId: string;
  method: string;
  signers: Record<string, unknown>;
}

function harness(signer: { guardian: string | null; rp_id_hash?: string | null }) {
  const sponsor = Keypair.random();
  const channel = Keypair.random();
  const svc = new LiveService({ deployment, sponsorSecret: sponsor.secret(), channelSecret: channel.secret(), log: () => undefined });
  const relayed: Relayed[] = [];
  const s = svc as unknown as Record<string, unknown>;
  s.relay = async (contractId: string, method: string, _args: unknown[], signers: Record<string, unknown> = {}) => {
    relayed.push({ contractId, method, signers });
    const returnValue = method === "deploy_passkey_account" ? ACCOUNT : method === "rotate_passkey" ? { rotation_count: 1 } : method === "cancel_invoice" ? "891833334" : { funded_amount: "10", funding_method: "DirectReconcile", locked_fx_rate_e7: "1" };
    return { hash: "ab".repeat(32), ledger: 1, returnValue, cpuInstructions: 9, checkAuthCpuInstructions: 0, feeBumped: true, feeSource: sponsor.publicKey(), feeChargedStroops: 100, explorerUrl: "x" };
  };
  (svc.chain as unknown as Record<string, unknown>).read = async (_id: string, method: string) => {
    if (method === "get_account") return { value: null, cpuInstructions: 1 };
    if (method === "get_signer") {
      return {
        value: { credential_id: "0102", public_key: "04" + "ab".repeat(64), rp_id_hash: signer.rp_id_hash ?? null, guardian: signer.guardian === "SPONSOR" ? sponsor.publicKey() : signer.guardian, auth_count: 0, rotation_count: 0, created_ledger: 5 },
        cpuInstructions: 1,
      };
    }
    return { value: null, cpuInstructions: 1 };
  };
  return { svc, sponsor, channel, relayed, s };
}

describe("LiveService CAP-71 guardian recovery", () => {
  const newPk = "04" + "cd".repeat(64);

  it("deploys with the API sponsor as guardian and returns a recovery code that unlocks rotate_passkey", async () => {
    const h = harness({ guardian: "SPONSOR" });
    const dep = await h.svc.deployPasskey({ credentialIdHex: "0102", publicKeyHex65: "04" + "ab".repeat(64), fundTestXlm: false, enableGuardian: true });
    expect(dep).toMatchObject({ accountAddress: ACCOUNT, guardian: h.sponsor.publicKey(), guardianIsApiSponsor: true });
    expect(dep.recoveryCode).toMatch(/^[0-9a-f]{32}$/);
    expect(h.relayed[0]?.method).toBe("deploy_passkey_account");

    const r = await h.svc.rotatePasskey({ accountId: ACCOUNT, newCredentialId: "A1B2", newPublicKey: newPk, recoveryCode: dep.recoveryCode! });
    expect(r).toMatchObject({ accountId: ACCOUNT, newCredentialId: "a1b2", oldCredentialId: "0102", guardian: h.sponsor.publicKey(), rotationCount: 1, feeBumped: true });
    const call = h.relayed.at(-1)!;
    expect(call.contractId).toBe(ACCOUNT);
    expect(call.method).toBe("rotate_passkey");
    // Authorized by the guardian through CAP-71 delegation, not by a passkey.
    const auth = call.signers[ACCOUNT] as { kind: string; delegates: Keypair[] };
    expect(auth.kind).toBe("delegates");
    expect(auth.delegates.map((d) => d.publicKey())).toEqual([h.sponsor.publicKey()]);
  });

  it("deploys without a guardian unless asked, and never hands out a recovery code then", async () => {
    const h = harness({ guardian: null });
    const dep = await h.svc.deployPasskey({ credentialIdHex: "0102", publicKeyHex65: "04" + "ab".repeat(64), fundTestXlm: false });
    expect(dep).toMatchObject({ guardian: null, guardianIsApiSponsor: false, recoveryCode: null });
  });

  it("never returns a recovery code for an account that already existed", async () => {
    const h = harness({ guardian: "SPONSOR" });
    const read = (h.svc.chain as unknown as Record<string, (id: string, m: string) => Promise<unknown>>).read!;
    (h.svc.chain as unknown as Record<string, unknown>).read = async (id: string, m: string) => (m === "get_account" ? { value: ACCOUNT, cpuInstructions: 1 } : read(id, m));
    const dep = await h.svc.deployPasskey({ credentialIdHex: "0102", publicKeyHex65: "04" + "ab".repeat(64), fundTestXlm: false, enableGuardian: true });
    expect(dep).toMatchObject({ alreadyExisted: true, guardianIsApiSponsor: true, recoveryCode: null });
    expect(h.relayed).toHaveLength(0);
  });

  it("refuses rotation with a wrong code, without a guardian, with a foreign guardian or a different RP ID", async () => {
    const ok = harness({ guardian: "SPONSOR", rp_id_hash: "49960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d9763" });
    const base = { accountId: ACCOUNT, newCredentialId: "a1", newPublicKey: newPk };
    expect(await codeOf(ok.svc.rotatePasskey({ ...base, recoveryCode: "0".repeat(32) }))).toBe("InvalidRecoveryCode");
    const code = recoveryCodeFor(ok.sponsor.rawSecretKey(), ACCOUNT);
    expect(await codeOf(ok.svc.rotatePasskey({ ...base, recoveryCode: code, newRpId: "waybill-login.evil" }))).toBe("RpIdMismatch");
    expect(await codeOf(ok.svc.rotatePasskey({ ...base, newPublicKey: "04" + "ab".repeat(64), recoveryCode: code }))).toBe("SameKey");
    expect(ok.relayed).toHaveLength(0);
    // sha256("localhost") is the pinned hash above, so the same RP ID passes.
    expect(await codeOf(ok.svc.rotatePasskey({ ...base, recoveryCode: code, newRpId: "localhost" }))).toBe("resolved");

    const none = harness({ guardian: null });
    expect(await codeOf(none.svc.rotatePasskey({ ...base, recoveryCode: code }))).toBe("NoGuardian");
    const foreign = harness({ guardian: Keypair.random().publicKey() });
    expect(await codeOf(foreign.svc.rotatePasskey({ ...base, recoveryCode: recoveryCodeFor(foreign.sponsor.rawSecretKey(), ACCOUNT) }))).toBe("GuardianNotManaged");
  });
});

describe("LiveService unbound reconcile and cancel authorization", () => {
  const invoice = (over: Record<string, unknown>) => ({
    id: "1010",
    creator: "",
    payer: null,
    status: "Draft",
    pay_symbol: "XLM",
    pay_token: ACCOUNT,
    created_ledger: 100,
    ...over,
  });

  it("refuses to bind a payer on an unbound invoice created by another account (403 CreatorSignatureRequired)", async () => {
    const h = harness({ guardian: null });
    h.s.readInvoice = async () => invoice({ creator: Keypair.random().publicKey() });
    const payer = Keypair.random().publicKey();
    expect(await codeOf(h.svc.reconcile(1010, { mode: "already-sent", payer }))).toBe("CreatorSignatureRequired");
    expect(h.relayed).toHaveLength(0);
  });

  it("refuses to bind a payer whose transfer to W... it cannot find (403 PayerNotVerified)", async () => {
    const h = harness({ guardian: null });
    h.s.readInvoice = async () => invoice({ creator: h.channel.publicKey() });
    h.s.liveQuote = async () => ({ pay_amount_stroops: "1000" });
    (h.svc.chain as unknown as Record<string, unknown>).server = {
      getLatestLedger: async () => ({ sequence: 500 }),
      getEvents: async () => ({ events: [], cursor: "" }),
    };
    const mallory = Keypair.random().publicKey();
    expect(await codeOf(h.svc.reconcile(1010, { mode: "already-sent", payer: mallory }))).toBe("PayerNotVerified");
    expect(h.relayed).toHaveLength(0);
  });

  it("binds a verified payer on its own unbound invoice, authorized as creator by the relayer channel", async () => {
    const h = harness({ guardian: null });
    const payer = Keypair.random().publicKey();
    h.s.readInvoice = async () => invoice({ creator: h.channel.publicKey() });
    h.s.liveQuote = async () => ({ pay_amount_stroops: "1000" });
    (h.svc.chain as unknown as Record<string, unknown>).server = {
      getLatestLedger: async () => ({ sequence: 500 }),
      getEvents: async () => ({
        events: [
          {
            topic: [scv.symbol("transfer"), scv.address(payer), scv.address(ESCROW), scv.string("native")],
            value: scv.struct({ amount: scv.i128(1000n), to_muxed_id: scv.u64(1010n) }),
            txHash: "cd".repeat(32),
            ledger: 120,
          },
        ],
        cursor: "",
      }),
    };
    const r = await h.svc.reconcile(1010, { mode: "already-sent", payer });
    expect(r.payer).toBe(payer);
    const call = h.relayed.at(-1)!;
    expect(call.method).toBe("reconcile_direct_muxed_deposit");
    // No payer signature is used: the creator (tx source) authorizes.
    expect(call.signers).toEqual({});
  });

  it("bound invoices reconcile without any creator check", async () => {
    const h = harness({ guardian: null });
    const payer = Keypair.random().publicKey();
    h.s.readInvoice = async () => invoice({ creator: Keypair.random().publicKey(), payer });
    const r = await h.svc.reconcile(1010, { mode: "already-sent" });
    expect(r.payer).toBe(payer);
    expect(h.relayed.at(-1)?.method).toBe("reconcile_direct_muxed_deposit");
  });

  it("cancel_invoice only for open invoices this API created", async () => {
    const h = harness({ guardian: null });
    h.s.readInvoice = async () => invoice({ creator: h.channel.publicKey(), status: "Funded", payer: ACCOUNT });
    expect(await h.svc.cancel(1010)).toMatchObject({ invoiceId: 1010, status: "Refunded", refundedStroops: "891833334", payer: ACCOUNT });
    expect(h.relayed.at(-1)?.method).toBe("cancel_invoice");
    h.s.readInvoice = async () => invoice({ creator: h.channel.publicKey(), status: "Completed" });
    expect(await codeOf(h.svc.cancel(1010))).toBe("InvalidInvoiceState");
    h.s.readInvoice = async () => invoice({ creator: Keypair.random().publicKey(), status: "Funded" });
    expect(await codeOf(h.svc.cancel(1010))).toBe("Unauthorized");
  });
});
