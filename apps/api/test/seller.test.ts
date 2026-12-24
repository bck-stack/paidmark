import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Keypair, scValToNative, type Deployment, type xdr } from "@paidmark/sdk";
import { createApp } from "../src/app.js";
import { LiveService } from "../src/service.js";
import { HttpError, type ApiService, type CreateInvoiceInput } from "../src/types.js";
import { C, G, PREPARE_ID, listen, makeService, postJson } from "./helpers.js";

/** Passkey seller identity: create_invoice and cancel_invoice signed by the studio's own C... account. */

const ESCROW = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";
const STUDIO = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const CONTRACTOR = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const TAX_XLM = Keypair.random().publicKey();
const SIG = {
  signatureHex64: "ab".repeat(64),
  authenticatorDataHex: "cd".repeat(37),
  clientDataJsonBase64: Buffer.from('{"type":"webauthn.get","challenge":"x"}').toString("base64"),
};

const deployment = {
  networkPassphrase: "Test SDF Network ; September 2015",
  rpcUrl: "https://soroban-testnet.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
  contracts: {
    fxGuard: { contractId: ESCROW },
    accountFactory: { contractId: "CCMKHMRFC367TWH7EDCDQD4RP3L5JXOQMSX64LOEGYWJ2JQTKTOBGLPG" },
    escrow: { contractId: ESCROW },
    passkeyAccount: { wasmHash: "00" },
  },
  references: { nativeXlmSac: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC", usdcSac: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA" },
  accounts: {},
  invoices: [],
  proofs: [],
} as unknown as Deployment;

const codeOf = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
    return "resolved";
  } catch (e) {
    return e instanceof HttpError ? e.code : String(e);
  }
};

const invoiceInput = (over: Partial<CreateInvoiceInput> = {}): CreateInvoiceInput => ({
  reference: "Studio retainer",
  currency: "EUR",
  amount: "5",
  pay: "USDC",
  slippageBps: 150,
  expiryDays: 30,
  milestones: [
    { label: "Delivery", bps: 5000 },
    { label: "Sign-off", bps: 5000 },
  ],
  ...over,
});

interface Prepared {
  method: string;
  args: xdr.ScVal[];
  signer: string;
}

/** LiveService with chain reads, prepareInvoke and completeInvoke stubbed. */
function harness(invoice: { creator: string; status?: string; payer?: string | null; expiry_ts?: string } = { creator: STUDIO }) {
  const sponsor = Keypair.random();
  const channel = Keypair.random();
  const svc = new LiveService({ deployment, sponsorSecret: sponsor.secret(), channelSecret: channel.secret(), log: () => undefined });
  const prepared: Prepared[] = [];
  const completed: string[] = [];
  const chain = svc.chain as unknown as Record<string, unknown>;
  chain.read = async (contractId: string, method: string) => {
    if (method === "get_signer") {
      if (contractId === STUDIO || contractId === CONTRACTOR) return { value: { credential_id: "01", public_key: "04" }, cpuInstructions: 1 };
      throw new Error("not a passkey account");
    }
    if (method === "get_stats") return { value: { next_invoice_id: "1030" }, cpuInstructions: 1 };
    if (method === "get_invoice") {
      return { value: { id: "1031", creator: invoice.creator, payer: invoice.payer ?? G, status: invoice.status ?? "Funded", pay_symbol: "XLM", also_accepts: [], dates: { early_until: "0", early_bps: 0, due_ts: "0", late_bps: 0 }, quoted_pay_amount_stroops: "50000000", expiry_ts: invoice.expiry_ts ?? String(Math.floor(Date.now() / 1000) + 86_400) }, cpuInstructions: 1 };
    }
    if (method === "quote_invoice") return { value: { pay_amount_stroops: "53500000" }, cpuInstructions: 1 };
    return { value: null, cpuInstructions: 1 };
  };
  chain.prepareInvoke = async (opts: { method: string; args: xdr.ScVal[]; contractId: string }, signer: string) => {
    prepared.push({ method: opts.method, args: opts.args, signer });
    return { opts, payload: new Uint8Array(32).fill(7), validUntil: 500, passkeyAddress: signer };
  };
  chain.completeInvoke = async (p: { opts: { method: string } }) => {
    completed.push(p.opts.method);
    const returnValue = p.opts.method === "create_invoice" ? "1030" : p.opts.method === "cancel_invoice" ? "53500000" : p.opts.method === "requote_invoice" ? { pay_amount_stroops: "54000000", fx_rate_e7: "108000000" } : null;
    return { hash: "ef".repeat(32), ledger: 9, returnValue, cpuInstructions: 9, checkAuthCpuInstructions: 4, feeBumped: true, feeSource: sponsor.publicKey(), feeChargedStroops: 100, explorerUrl: "x" };
  };
  // Horizon is not reachable from unit tests: only the demo studio's accounts hold trustlines.
  const studio: string[] = Object.values(svc.studioAccounts());
  Object.assign(svc as unknown as Record<string, unknown>, {
    canReceive: async (r: string, code: string) => r.startsWith("C") || studio.includes(r) || (code === "XLM" && r === TAX_XLM),
    ensureStudio: async () => undefined,
  });
  return { svc, sponsor, channel, prepared, completed };
}

describe("LiveService passkey seller identity", () => {
  it("prepareCreate makes the studio's C... account the create_invoice creator and the passkey signer", async () => {
    const h = harness();
    const p = await h.svc.prepareCreate({ ...invoiceInput(), creatorAccount: STUDIO });
    expect(h.prepared).toHaveLength(1);
    expect(h.prepared[0]!.method).toBe("create_invoice");
    expect(h.prepared[0]!.signer).toBe(STUDIO);
    expect(scValToNative(h.prepared[0]!.args[0]!)).toBe(STUDIO);
    expect(p.prepareId).toBe(p.requestId);
    expect(p.challengeHex32).toBe("07".repeat(32));
    expect(p.challengeBase64Url).toBe(Buffer.from(new Uint8Array(32).fill(7)).toString("base64url"));
    expect(p.action).toBe(`create_invoice(#1030, creator ${STUDIO})`);
  });

  it("counts the discount and due dates from now", async () => {
    const dates = async (over: Partial<CreateInvoiceInput>) => {
      const h = harness();
      await h.svc.prepareCreate({ ...invoiceInput(over), creatorAccount: STUDIO });
      const now = Date.now() / 1000;
      const d = scValToNative(h.prepared[0]!.args[13]!) as { early_until: bigint; early_bps: number; due_ts: bigint; late_bps: number };
      const inMinutes = (ts: bigint) => (ts === 0n ? 0 : Math.round((Number(ts) - now) / 60));
      return [inMinutes(d.early_until), d.early_bps, inMinutes(d.due_ts), d.late_bps];
    };
    expect(await dates({})).toEqual([0, 0, 0, 0]);
    expect(await dates({ earlyDays: 10, earlyBps: 200, dueDays: 14, lateBps: 500 })).toEqual([14_400, 200, 20_160, 500]);
    expect(await dates({ dueDays: 1 / 1440 })).toEqual([0, 0, 1, 0]);
  });

  it("a euro invoice takes EURC and USDC as far as everyone can receive both, and says how a dispute ends", async () => {
    const terms = async (over: Partial<CreateInvoiceInput>, broken = false) => {
      const h = harness();
      (h.svc as unknown as Record<string, unknown>).quote = async () => (broken ? Promise.reject(new Error("StaleOraclePrice")) : {});
      await h.svc.prepareCreate({ ...invoiceInput(over), creatorAccount: STUDIO });
      const args = h.prepared[0]!.args.map((a) => scValToNative(a) as unknown);
      const t = args[12] as { arbiter: string | null; decision_secs: bigint; undecided_bps: number };
      return { others: args[7], arbiter: t.arbiter === h.svc.roles().escrowArbiter ? "demo" : t.arbiter, secs: Number(t.decision_secs), bps: t.undecided_bps };
    };
    expect(await terms({})).toEqual({ others: ["EURC"], arbiter: "demo", secs: 14 * 86_400, bps: 5_000 });
    expect((await terms({ pay: "EURC" })).others).toEqual(["USDC"]);
    expect((await terms({ pay: "XLM" })).others).toEqual([]);
    expect((await terms({ currency: "USD" })).others).toEqual([]);
    expect((await terms({ alsoAccept: ["XLM", "USDC"] })).others).toEqual(["XLM"]);
    // A second token without a price does not stop the invoice, unless the seller asked for it.
    expect((await terms({}, true)).others).toEqual([]);
    await expect(terms({ alsoAccept: ["XLM"] }, true)).rejects.toThrow("StaleOraclePrice");
    // Someone else's invoice has no arbiter unless it names one.
    const splits = [{ recipient: CONTRACTOR, bps: 10_000 }];
    expect(await terms({ splits, decisionHours: 1, undecidedBps: 7_000 })).toEqual({ others: ["EURC"], arbiter: null, secs: 3_600, bps: 7_000 });
    expect((await terms({ splits, arbiter: G })).arbiter).toBe(G);
  });

  it("prepareCreate refuses a creator that is not a deployed passkey account", async () => {
    const h = harness();
    expect(await codeOf(h.svc.prepareCreate({ ...invoiceInput(), creatorAccount: ESCROW }))).toBe("CreatorNotPasskey");
    expect(await codeOf(h.svc.prepareCreate({ ...invoiceInput(), creatorAccount: G }))).toBe("CreatorNotPasskey");
    expect(h.prepared).toHaveLength(0);
  });

  it("submitCreate returns the new invoice with creator === creatorAccount, and each prepare id works once", async () => {
    const h = harness();
    const p = await h.svc.prepareCreate({ ...invoiceInput(), creatorAccount: STUDIO });
    const r = await h.svc.submitCreate(p.prepareId, SIG);
    expect(r).toMatchObject({ invoiceId: 1030, creator: STUDIO, txHash: "ef".repeat(32) });
    expect(r.muxedAddress).toMatch(/^W/);
    expect(r.tx.feeBumped).toBe(true);
    expect(r.tx.userFeeStroops).toBe(0);
    expect(h.completed).toEqual(["create_invoice"]);
    expect(await codeOf(h.svc.submitCreate(p.prepareId, SIG))).toBe("RequestExpired");
  });

  it("prepareCancel builds a cancel_invoice challenge signed by invoice.creator", async () => {
    const h = harness({ creator: STUDIO, status: "Funded" });
    const p = await h.svc.prepareCancel(1031);
    expect(h.prepared[0]).toMatchObject({ method: "cancel_invoice", signer: STUDIO });
    expect(scValToNative(h.prepared[0]!.args[0]!)).toBe(1031n);
    const r = await h.svc.submitCancel(1031, p.prepareId, SIG);
    expect(r).toMatchObject({ invoiceId: 1031, status: "Refunded", refundedStroops: "53500000", payer: G, authorizedBy: "creator-passkey" });
    expect(h.completed).toEqual(["cancel_invoice"]);
  });

  it("prepareCancel refuses relayer-created and closed invoices", async () => {
    expect(await codeOf(harness({ creator: G }).svc.prepareCancel(1031))).toBe("CreatorNotPasskey");
    expect(await codeOf(harness({ creator: STUDIO, status: "Completed" }).svc.prepareCancel(1031))).toBe("InvalidInvoiceState");
    expect(await codeOf(harness({ creator: STUDIO, status: "Refunded" }).svc.prepareCancel(1031))).toBe("InvalidInvoiceState");
  });

  it("prepareRequote and submitRequote replace the stored quote of an unpaid invoice with the creator's passkey", async () => {
    const h = harness({ creator: STUDIO, status: "Draft" });
    const p = await h.svc.prepareRequote(1031);
    expect(h.prepared[0]).toMatchObject({ method: "requote_invoice", signer: STUDIO });
    expect(await codeOf(h.svc.submitCancel(1031, p.prepareId, SIG))).toBe("PrepareMismatch");
    const r = await h.svc.submitRequote(1031, p.prepareId, SIG);
    expect(r).toMatchObject({ invoiceId: 1031, paySymbol: "XLM", previousPayAmountStroops: "50000000", quotedPayAmountStroops: "54000000", quotedFxRateE7: "108000000", authorizedBy: "creator-passkey" });
    expect(h.completed).toEqual(["requote_invoice"]);
  });

  it("requote refuses funded, expired, relayer-created and wrongly authorized invoices", async () => {
    expect(await codeOf(harness({ creator: STUDIO, status: "Funded" }).svc.prepareRequote(1031))).toBe("InvalidInvoiceState");
    expect(await codeOf(harness({ creator: STUDIO, status: "Draft", expiry_ts: "1" }).svc.prepareRequote(1031))).toBe("InvalidInvoiceState");
    expect(await codeOf(harness({ creator: G, status: "Draft" }).svc.prepareRequote(1031))).toBe("CreatorNotPasskey");
    const h = harness({ creator: STUDIO, status: "Draft" });
    const { deriveCancelCode } = await import("../src/guardian.js");
    expect(await codeOf(h.svc.requote(1031, undefined))).toBe("InvalidCancelCode");
    expect(await codeOf(h.svc.requote(1031, "0".repeat(32)))).toBe("InvalidCancelCode");
    expect(await codeOf(h.svc.requote(1031, deriveCancelCode(h.channel.rawSecretKey(), 1031)))).toBe("Unauthorized");
    expect(h.prepared).toHaveLength(0);
  });

  it("a prepare id only submits through its own action and invoice", async () => {
    const h = harness({ creator: STUDIO });
    const create = await h.svc.prepareCreate({ ...invoiceInput(), creatorAccount: STUDIO });
    const cancel = await h.svc.prepareCancel(1031);
    expect(await codeOf(h.svc.submitCancel(1031, create.prepareId, SIG))).toBe("PrepareMismatch");
    expect(await codeOf(h.svc.submitCancel(1099, cancel.prepareId, SIG))).toBe("PrepareMismatch");
    expect(await codeOf(h.svc.submitCreate(cancel.prepareId, SIG))).toBe("PrepareMismatch");
    // The generic fund / release / milestone submit refuses seller actions too.
    expect(await codeOf(h.svc.submitPrepared(create.prepareId, SIG))).toBe("PrepareMismatch");
    expect(h.completed).toHaveLength(0);
    // A refused attempt does not burn the id.
    expect((await h.svc.submitCancel(1031, cancel.prepareId, SIG)).status).toBe("Refunded");
  });

  it("the relayer cancel path is labelled and points passkey-created invoices at prepare-cancel", async () => {
    const h = harness({ creator: STUDIO });
    const { deriveCancelCode } = await import("../src/guardian.js");
    const code = deriveCancelCode(h.channel.rawSecretKey(), 1031);
    const err = await h.svc.cancel(1031, code).catch((e: unknown) => e as HttpError);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(403);
    expect((err as HttpError).message).toMatch(/prepare-cancel/);
  });
});

describe("settlement assets and default splits", () => {
  it("the demo studio's accounts come from the relayer key, so a restart finds them again", () => {
    const h = harness();
    const { contractor, taxVault, studioOps } = h.svc.studioAccounts();
    expect(h.svc.defaultSplits()).toEqual([
      { recipient: contractor, bps: 8000 },
      { recipient: taxVault, bps: 1500 },
      { recipient: studioOps, bps: 500 },
    ]);
    const again = new LiveService({ deployment, channelSecret: h.channel.secret(), log: () => undefined });
    expect(again.studioAccounts()).toEqual(h.svc.studioAccounts());
    expect(harness().svc.studioAccounts().contractor).not.toBe(contractor);
  });

  it("EURC settles euro invoices only, through Circle's EURC contract", async () => {
    const h = harness();
    await h.svc.prepareCreate({ ...invoiceInput({ pay: "EURC" }), creatorAccount: STUDIO });
    expect(scValToNative(h.prepared[0]!.args[5]!)).toBe("CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ");
    expect(scValToNative(h.prepared[0]!.args[6]!)).toBe("EURC");
    expect(await codeOf(h.svc.prepareCreate({ ...invoiceInput({ pay: "EURC", currency: "USD" }), creatorAccount: STUDIO }))).toBe("UnsupportedPair");
    expect(await codeOf(h.svc.quote("USD", "5", "EURC"))).toBe("UnsupportedPair");
  });

  it("a USDC invoice with a G... recipient lacking a USDC trustline is refused before anything is signed", async () => {
    const h = harness();
    const splits = [
      { recipient: CONTRACTOR, bps: 8000 },
      { recipient: TAX_XLM, bps: 2000 },
    ];
    expect(await codeOf(h.svc.prepareCreate({ ...invoiceInput({ splits }), creatorAccount: STUDIO }))).toBe("RecipientNoTrustline");
    expect(h.prepared).toHaveLength(0);
    // The same split is fine for XLM, which needs no trustline.
    await h.svc.prepareCreate({ ...invoiceInput({ splits, pay: "XLM" }), creatorAccount: STUDIO });
    expect(h.prepared).toHaveLength(1);
    // An address nobody opened yet could not be paid at all.
    const unopened = [{ recipient: Keypair.random().publicKey(), bps: 10_000 }];
    expect(await codeOf(h.svc.prepareCreate({ ...invoiceInput({ splits: unopened, pay: "XLM" }), creatorAccount: STUDIO }))).toBe("RecipientNotOpen");
    expect(h.prepared).toHaveLength(1);
  });
});

describe("passkey seller routes", () => {
  let server: Server;
  let base: string;
  const calls: { method: string; args: unknown[] }[] = [];
  const record =
    <K extends keyof ApiService>(name: K, impl: ApiService[K]) =>
    (...args: unknown[]) => {
      calls.push({ method: name, args });
      return (impl as (...a: unknown[]) => unknown)(...args);
    };
  beforeAll(async () => {
    const stub = makeService();
    const svc = makeService({
      prepareCreate: record("prepareCreate", stub.prepareCreate) as ApiService["prepareCreate"],
      submitCreate: record("submitCreate", stub.submitCreate) as ApiService["submitCreate"],
      prepareCancel: record("prepareCancel", stub.prepareCancel) as ApiService["prepareCancel"],
      submitCancel: record("submitCancel", stub.submitCancel) as ApiService["submitCancel"],
    });
    ({ server, base } = await listen(createApp(svc, { writeLimitPerMinute: 1000 })));
  });
  afterAll(() => server.close());

  const body = { reference: "Studio retainer", currency: "EUR", amount: "5", pay: "USDC", milestones: [{ label: "All", bps: 10000 }] };

  it("POST /api/invoices/prepare-create needs a C... creatorAccount and returns prepareId and challengeBase64Url", async () => {
    expect((await postJson(base, "/api/invoices/prepare-create", body)).status).toBe(400);
    expect((await postJson(base, "/api/invoices/prepare-create", { ...body, creatorAccount: G })).status).toBe(400);
    const r = await postJson(base, "/api/invoices/prepare-create", { ...body, creatorAccount: C });
    expect(r.status).toBe(200);
    const j = (await r.json()) as { prepareId: string; challengeBase64Url: string; signer: string };
    expect(j.prepareId).toBe(PREPARE_ID);
    expect(j.signer).toBe(C);
    expect(Buffer.from(j.challengeBase64Url, "base64url").toString("hex")).toBe("11".repeat(32));
    const call = calls.find((c) => c.method === "prepareCreate")!;
    expect(call.args[0]).toMatchObject({ creatorAccount: C, slippageBps: 150, expiryDays: 30 });
  });

  it("POST /api/invoices/submit-create validates the assertion and emits invoice.created with the passkey creator", async () => {
    expect((await postJson(base, "/api/invoices/submit-create", { prepareId: "nope", ...SIG })).status).toBe(400);
    expect((await postJson(base, "/api/invoices/submit-create", { prepareId: PREPARE_ID })).status).toBe(400);
    const r = await postJson(base, "/api/invoices/submit-create", { prepareId: PREPARE_ID, ...SIG });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ invoiceId: 1030, creator: C });
    const events = (await (await fetch(`${base}/api/webhooks/events`)).json()) as { events: { eventType: string; invoiceId: number; payloadJson: string }[] };
    const created = events.events.find((e) => e.eventType === "invoice.created" && e.invoiceId === 1030)!;
    expect(created.payloadJson).toContain("creator-passkey");
  });

  it("requote routes need the cancelCode or the creator's assertion and emit invoice.requoted", async () => {
    expect((await postJson(base, "/api/invoices/1040/requote", {})).status).toBe(403);
    expect((await postJson(base, "/api/invoices/1040/submit-requote", { prepareId: PREPARE_ID })).status).toBe(400);
    const p = await postJson(base, "/api/invoices/1040/prepare-requote");
    expect(await p.json()).toMatchObject({ action: "requote_invoice(1040)" });
    const r = await postJson(base, "/api/invoices/1040/submit-requote", { prepareId: PREPARE_ID, ...SIG });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ quotedPayAmountStroops: "54000000", authorizedBy: "creator-passkey" });
    const byCode = await postJson(base, "/api/invoices/1041/requote", { cancelCode: "a".repeat(32) });
    expect(await byCode.json()).toMatchObject({ authorizedBy: "relayer-cancel-code" });
    const { events } = (await (await fetch(`${base}/api/webhooks/events`)).json()) as { events: { eventType: string; invoiceId: number; summary: string }[] };
    expect(events.filter((e) => e.eventType === "invoice.requoted").map((e) => e.invoiceId).sort()).toEqual([1040, 1041]);
  });

  it("POST /api/invoices/:id/prepare-cancel and submit-cancel need no cancelCode and emit invoice.refunded", async () => {
    expect((await postJson(base, "/api/invoices/abc/prepare-cancel")).status).toBe(400);
    const p = await postJson(base, "/api/invoices/1031/prepare-cancel");
    expect(p.status).toBe(200);
    expect(await p.json()).toMatchObject({ prepareId: PREPARE_ID, action: "cancel_invoice(1031)" });
    const r = await postJson(base, "/api/invoices/1031/submit-cancel", { prepareId: PREPARE_ID, ...SIG });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ status: "Refunded", authorizedBy: "creator-passkey" });
    expect(calls.find((c) => c.method === "submitCancel")!.args[0]).toBe(1031);
    const events = (await (await fetch(`${base}/api/webhooks/events`)).json()) as { events: { eventType: string; invoiceId: number; payloadJson: string }[] };
    expect(events.events.some((e) => e.eventType === "invoice.refunded" && e.invoiceId === 1031 && e.payloadJson.includes("creator-passkey"))).toBe(true);
  });

  it("the prepare and submit responses never carry a cancelCode", async () => {
    const p = await (await postJson(base, "/api/invoices/prepare-create", { ...body, creatorAccount: C })).text();
    const s = await (await postJson(base, "/api/invoices/submit-create", { prepareId: PREPARE_ID, ...SIG })).text();
    expect(p).not.toMatch(/cancelCode/);
    expect(s).not.toMatch(/cancelCode/);
  });
});
