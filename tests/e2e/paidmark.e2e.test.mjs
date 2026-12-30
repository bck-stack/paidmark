/**
 * Paidmark end-to-end suite (`pnpm test:e2e`, Node's built-in test runner).
 *
 * Starts the built apps/api on a free ephemeral port (PORT=0) against the
 * live Stellar Testnet deployment in deployments/testnet.json and checks
 * the read paths end to end: health, state, a live fx-guard quote, the
 * 5-check self-test (0 XLM spent), the client checkout SPA route, the 0-CDN
 * offline refund exit page, SEP-0007 URI derivation, offline CRC16 W...
 * parity with @stellar/stellar-sdk, bookkeeping / receipt / tax CSVs, the
 * SHA-256 receipt fingerprint (/api/invoices/:id/receipt, /?receipt=1001),
 * live stats (/api/stats, POST /api/stats/check, /?view=stats), the savings
 * calculator against live Reflector rates, deployments/live-runs.json, the
 * live USDC showcase invoice (EUR billed, Circle Testnet USDC settled) and
 * Proof #15 (create_invoice and cancel_invoice signed by the studio's own
 * passkey account as creator), plus input validation of the seller routes,
 * the 3-key role separation, the dual-oracle fx-guard (Reflector fiat
 * EUR/USD and RedStone), the unallocated-refund proofs (#17
 * refund_unallocated_deposit, #18 requote_invoice), live CCTP domain 27
 * reachability, the SDF Test Anchor discovery and the embed button.
 *
 * It submits nothing: every call is a read or a simulation, so reruns are
 * deterministic and cost 0 XLM. Needs `pnpm build` first.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { checkMobileViewports, findChromeBinary } from "./viewport-check.mjs";
import {
  BOOKKEEPING_COLUMNS,
  DEMO_INCOME_SECRET,
  RECOVERY_FILE,
  StrKey,
  TAX_SUMMARY_COLUMNS,
  TESTNET,
  PaidmarkStellar,
  auditRecoveryHtml,
  hexToBytes,
  incomeOwner,
  scv,
  bookkeepingCsv,
  buildSep0007PayUri,
  calculateRailSavings,
  canonicalJson,
  canonicalReceipt,
  deriveInvoiceAddress,
  fingerprintOf,
  sha256Hex,
  verifyHeartbeatRun,
  parseSep0007PayUri,
  receiptToCsv,
  recoveryCspFromHtml,
  stroopsToSep7Amount,
  taxSplitSummary,
  taxSummaryCsv,
} from "../../packages/sdk/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const deployment = JSON.parse(readFileSync(join(ROOT, "deployments", "testnet.json"), "utf8"));
const ESCROW = deployment.contracts.escrow.contractId;
const OPEN_INVOICE = 1003;
const COMPLETED_INVOICE = 1001;

let child;
let base = "";
let output = "";

async function startApi() {
  child = spawn(process.execPath, [join(ROOT, "apps", "api", "dist", "index.js")], {
    cwd: ROOT,
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  for (let i = 0; i < 180; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const port = /Paidmark on http:\/\/localhost:(\d+)/.exec(output)?.[1];
    if (port) {
      assert.notEqual(port, "0", "API reported port 0 instead of the bound port");
      base = `http://127.0.0.1:${port}`;
      return;
    }
    if (child.exitCode !== null) break;
  }
  throw new Error(`API did not start:\n${output}`);
}

async function json(path, init) {
  const res = await fetch(base + path, init);
  const body = await res.json();
  return { status: res.status, body, headers: res.headers };
}

const post = (path, body) =>
  json(path, { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

before(startApi, { timeout: 120_000 });
after(() => child?.kill());

/** All scripts of the page: the first one and the ones it loads when a visitor opens a tab or another page. */
async function pageScripts(origin, html) {
  const entry = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
  if (!entry) throw new Error("no JS bundle referenced");
  const read = async (path) => {
    const res = await fetch(origin + path);
    if (!res.ok || !/javascript/.test(res.headers.get("content-type") ?? "")) throw new Error(`${path} is not served as a script`);
    return res.text();
  };
  const first = await read(entry);
  const later = [...new Set([...first.matchAll(/["'`](?:\.\/|assets\/)([\w.-]+\.js)["'`]/g)].map((m) => `/assets/${m[1]}`))].filter((p) => p !== entry);
  return { entry, count: later.length + 1, js: [first, ...(await Promise.all(later.map(read)))].join("\n") };
}

describe("API on an ephemeral port", () => {
  let state;

  it("GET /api/health reports Protocol 30 Testnet and the deployed contracts", async () => {
    const { status, body } = await json("/api/health");
    assert.equal(status, 200);
    assert.equal(body.protocolVersion, 30);
    assert.equal(body.network, "testnet");
    assert.equal(body.contracts.escrow, ESCROW);
    assert.equal(body.contracts.accountFactory, deployment.contracts.accountFactory.contractId);
    assert.ok(StrKey.isValidEd25519PublicKey(body.externalWalletAccount));
  });

  it("GET /api/state returns the live ledger, Reflector prices and the recorded proofs", async () => {
    const r = await json("/api/state");
    assert.equal(r.status, 200);
    state = r.body;
    assert.ok(state.ledger.protocolVersion >= 30);
    assert.ok(Number(state.fx.xlm_usd_e7) > 0 && Number(state.fx.eur_usd_e7) > 0);
    assert.equal(state.deployment.proofs.length, deployment.proofs.length);
    for (const inv of deployment.invoices) {
      const live = state.invoices.find((i) => Number(i.id) === inv.invoiceId);
      assert.ok(live, `#${inv.invoiceId} missing from state`);
      assert.equal(live.muxedAddress, inv.muxedAddress);
    }
  });

  it("GET /api/quote runs a live fx-guard quote and validates input", async () => {
    const ok = await json("/api/quote?currency=EUR&amount=25&pay=XLM");
    assert.equal(ok.status, 200);
    assert.ok(BigInt(ok.body.pay_amount_stroops) > 0n);
    assert.ok(ok.body.cpuInstructions > 0);
    const bad = await json("/api/quote?currency=GBP&amount=-1&pay=BTC");
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, "ValidationError");
  });

  it("POST /api/self-test passes all 5 checks and spends 0 XLM", { timeout: 60_000 }, async () => {
    const { status, body } = await post("/api/self-test");
    assert.equal(status, 200);
    assert.equal(body.total, 5);
    assert.equal(body.passed, 5, JSON.stringify(body.checks.filter((c) => !c.pass)));
    assert.equal(body.xlmSpent, "0");
  });

  it(`GET /?invoice=${OPEN_INVOICE} serves the SPA with the checkout, SEP-0007 and tax summary UI`, async () => {
    const res = await fetch(`${base}/?invoice=${OPEN_INVOICE}`);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.ok(html.includes('<div id="root">'));
    assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    const { js } = await pageScripts(base, html);
    for (const needle of [
      "checkout-view",
      "Any Stellar Wallet",
      "Open in Stellar Wallet (SEP-0007)",
      "No wallet? Let the demo wallet pay",
      "Tax & Split Summary",
      "Download Offline Recovery HTML",
    ]) {
      assert.ok(js.includes(needle), `bundle is missing "${needle}"`);
    }
  });

  it("fund-from-box and reconcile reject bad input (400) and non-Draft invoices (409)", async () => {
    assert.equal((await post(`/api/invoices/${OPEN_INVOICE}/reconcile`, { payer: "nobody" })).status, 400);
    assert.equal((await post(`/api/invoices/${OPEN_INVOICE}/fund-from-box`, { mode: "steal" })).status, 400);
    for (const [path, body] of [["reconcile", {}], ["fund-from-box", { mode: "demo-wallet" }]]) {
      const r = await post(`/api/invoices/${OPEN_INVOICE}/${path}`, body);
      assert.equal(r.status, 409);
      assert.equal(r.body.code, "InvalidInvoiceState");
    }
  });
});

describe("USDC settlement and passkey seller identity on the live escrow", () => {
  it("the USDC showcase invoice is billed in EUR, settles in Circle Testnet USDC and has its checkout route", async () => {
    const showcase = deployment.invoices.find((i) => i.payAsset === "USDC");
    assert.ok(showcase, "no USDC showcase invoice recorded");
    assert.equal(deployment.usdcShowcase.invoiceId, showcase.invoiceId);
    const { status, body } = await json(`/api/invoices/${showcase.invoiceId}`);
    assert.equal(status, 200);
    const inv = body.invoice;
    assert.equal(inv.invoice_currency, "EUR");
    assert.equal(inv.pay_symbol, "USDC");
    assert.equal(inv.pay_token, deployment.references.usdcSac);
    assert.equal(inv.muxedAddress, deriveInvoiceAddress(ESCROW, showcase.invoiceId));
    assert.ok(["Funded", "PartiallyReleased", "Completed"].includes(inv.status), inv.status);
    assert.deepEqual(inv.splits.map((s) => s.bps), [8000, 1500, 500]);
    assert.deepEqual(inv.splits.slice(1).map((s) => s.recipient), deployment.usdcShowcase.splits.slice(1).map((s) => s.recipient));
    const page = await fetch(`${base}/?invoice=${showcase.invoiceId}`);
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes('<div id="root">'));
    const proof = deployment.proofs.find((p) => p.step === 16);
    assert.equal(proof.invoiceId, showcase.invoiceId);
    assert.equal(proof.settlementAsset, "USDC");
  });

  it("Proof #15: the studio passkey account is the on-chain creator of a cancelled, refunded invoice", async () => {
    const seller = deployment.passkeySeller;
    const proof = deployment.proofs.find((p) => p.step === 15);
    assert.ok(seller && proof, "Proof #15 not recorded");
    assert.equal(proof.txHash, seller.createTx);
    assert.equal(proof.cancelTxHash, seller.cancelTx);
    assert.equal(proof.creator, seller.account);
    assert.equal(proof.feeBumped, true);
    assert.ok(proof.checkAuthCpuInstructions > 0);
    const { body } = await json(`/api/invoices/${seller.invoiceId}`);
    assert.equal(body.invoice.creator, seller.account);
    assert.equal(body.invoice.status, "Refunded");
    assert.equal(body.invoice.refunded_amount, seller.refundedStroops);
    const signer = await json(`/api/passkey/${seller.account}`);
    assert.equal(signer.status, 200);
    assert.equal(signer.body.rpIdHashHex, deployment.rpIdPinning.rpIdHash);
    assert.ok(signer.body.authCount >= 2, `auth_count ${signer.body.authCount}`);
  });

  it("passkey seller routes validate input and refuse invoices whose creator is not a passkey (0 XLM)", async () => {
    assert.equal((await post("/api/invoices/prepare-create", { reference: "x", currency: "EUR", amount: "1", pay: "USDC", milestones: [{ label: "a", bps: 10000 }] })).status, 400);
    assert.equal((await post("/api/invoices/submit-create", { prepareId: "not-a-uuid" })).status, 400);
    const relayerInvoice = await post(`/api/invoices/${OPEN_INVOICE}/prepare-cancel`);
    assert.equal(relayerInvoice.status, 409);
    assert.equal(relayerInvoice.body.code, "CreatorNotPasskey");
    const closed = await post(`/api/invoices/${deployment.passkeySeller.invoiceId}/prepare-cancel`);
    assert.equal(closed.status, 409);
    assert.equal(closed.body.code, "InvalidInvoiceState");
  });
});

describe("roles, oracles, unallocated refunds and ecosystem rails (read-only)", () => {
  const chain = new PaidmarkStellar({ rpcUrl: deployment.rpcUrl, readSource: deployment.accounts.relayer });

  it("health and state report three distinct role keys; the deployment records the same split", async () => {
    const { body: h } = await json("/api/health");
    assert.equal(h.roleSeparation, true);
    assert.equal(new Set([h.roles.feeSponsor, h.roles.escrowArbiter, h.roles.recoveryGuardian]).size, 3);
    const r = deployment.roleSeparation;
    assert.equal(r.roleSeparation, true);
    assert.equal(new Set([r.feeSponsor, r.escrowArbiter, r.recoveryGuardian]).size, 3);
    assert.equal(deployment.accounts.escrowArbiter, r.escrowArbiter);
    assert.equal(deployment.guardianRecovery.guardian, r.recoveryGuardian);
    const cfg = (await chain.read(ESCROW, "get_config")).value;
    assert.equal(cfg.arbiter, r.escrowArbiter, "on-chain arbiter is not the recorded arbiter key");
    assert.notEqual(cfg.arbiter, r.feeSponsor);
  });

  it("fx-guard reads the Reflector crypto feed, the Reflector fiat feed (real EUR/USD) and RedStone", async () => {
    const cfg = (await chain.read(deployment.contracts.fxGuard.contractId, "get_config")).value;
    assert.equal(cfg.crypto_oracle, "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63");
    assert.equal(cfg.fiat_oracle, "CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W");
    assert.equal(cfg.secondary_oracle, "CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3");
    assert.equal(Number(cfg.max_deviation_bps), 200);
    const { body: s } = await json("/api/state");
    assert.ok(Number(s.fx.eur_usd_e7) > 9_000_000 && Number(s.fx.eur_usd_e7) < 13_000_000, s.fx.eur_usd_e7);
    assert.equal(s.fx.diverged, false);
    const q = await json("/api/quote?currency=EUR&amount=10&pay=USDC");
    assert.equal(q.body.invoice_currency, "EUR");
    assert.equal(q.body.invoice_price_e7, s.fx.eur_usd_e7);
  });

  it("Proof #17: the underpaid direct transfer was refunded with a spent, single-use tx_ref and the invoice holds nothing", async () => {
    const u = deployment.unallocatedRefund;
    assert.equal(u.proofStep, 17);
    assert.equal(u.reconcileRejection, "AmountTooLow");
    assert.equal(u.replayRejection, "TxAlreadyReconciled");
    assert.equal(BigInt(u.refundedStroops), BigInt(u.sentStroops));
    const reg = (await chain.read(ESCROW, "get_reconciled_tx", [scv.bytes(hexToBytes(u.transferTx))])).value;
    assert.equal(Number(reg), 0, "tx_ref is not marked as refunded");
    const { body } = await json(`/api/invoices/${u.invoiceId}`);
    assert.equal(body.invoice.funded_amount, "0");
    assert.ok(deployment.proofs.some((p) => p.step === 17 && p.txHash === u.refundTx));
  });

  it("Proof #18: requote_invoice stored the live quote on the Draft invoice", async () => {
    const r = deployment.requote;
    const { body } = await json(`/api/invoices/${r.invoiceId}`);
    assert.ok(["Draft", "Refunded"].includes(body.invoice.status), body.invoice.status);
    assert.equal(body.invoice.quoted_pay_amount_stroops, r.quotedPayAmountStroops);
    assert.ok(deployment.proofs.some((p) => p.step === 18 && p.txHash === r.txHash));
  });

  it("Circle CCTP TokenMessengerMinter and MessageTransmitter are live on Stellar Testnet domain 27", async () => {
    assert.equal(deployment.cctp.reachable, true);
    assert.equal(Number(deployment.cctp.live.localDomain), 27);
    const { status, body } = await json("/api/cctp/config");
    assert.equal(status, 200);
    assert.equal(body.tokenMessengerMinter, "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP");
    assert.equal(body.messageTransmitter, "CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY");
    assert.equal(body.live.reachable, true, JSON.stringify(body.live));
    assert.equal(body.live.localDomain, 27);
    const bad = await json("/api/cctp/attestation/6/not-a-hash");
    assert.equal(bad.status, 400);
  });

  it("SDF Test Anchor: live SEP-45 and SEP-24 discovery, and the recorded live verification", async () => {
    const { status, body } = await json("/api/anchor/info");
    assert.equal(status, 200);
    assert.equal(body.toml.webAuthContractId, "CD3LA6RKF5D2FN2R2L57MWXLBRSEWWENE74YBEFZSSGNJRJGICFGQXMX");
    assert.equal(body.sep24.deposit.enabled, true);
    const a = deployment.anchor;
    assert.ok(a, "scripts/prove-anchor-sep45.mjs has not recorded a verification");
    assert.equal(a.sep45.challenge.serverSignatureValid, true);
    assert.equal(typeof a.sep45.token.status, "number");
  });

  it("GET /embed/paidmark-button.js serves the 0-dependency Pay with Paidmark button", async () => {
    const res = await fetch(`${base}/embed/paidmark-button.js`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    const js = await res.text();
    assert.ok(js.includes("/?invoice="));
    assert.ok(!/innerHTML|https?:\/\//.test(js));
    // Only the card with a locked file asks for anything, and only its own origin.
    assert.deepEqual(js.match(/fetch\([^)]*/g)?.length, 1);
    assert.ok(js.includes("/embed/locked/"));
  });
});

describe("offline refund exit", () => {
  it("GET /paidmark.tgz serves the command line as an npm package", async () => {
    const pack = Buffer.from(await (await fetch(`${base}/paidmark.tgz`)).arrayBuffer());
    assert.ok(pack[0] === 0x1f && pack[1] === 0x8b, "not a gzip archive; run pnpm build");
  });

  it("GET /recovery serves the committed file with 0 external scripts, 0 CDNs and a default-src 'none' CSP", async () => {
    const res = await fetch(`${base}/recovery`);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.equal(html, readFileSync(join(ROOT, RECOVERY_FILE), "utf8"));
    const header = res.headers.get("content-security-policy") ?? "";
    assert.ok(header.startsWith(recoveryCspFromHtml(html)), "header CSP differs from the page's meta CSP");
    const audit = auditRecoveryHtml(html);
    assert.equal(audit.externalScripts, 0);
    assert.equal(audit.externalStyles, 0);
    assert.deepEqual(audit.cdnUrls, []);
    assert.deepEqual(audit.networkApis, []);
    assert.deepEqual(audit.externalResources, []);
    assert.equal(audit.ok, true);
    const dl = await fetch(`${base}/recovery?download=1`);
    assert.match(dl.headers.get("content-disposition") ?? "", /attachment; filename="?paidmark-refund-exit\.html/);
  });

  it("the page's inline CRC16-XModem encoder derives the same W... as @stellar/stellar-sdk", async () => {
    const html = readFileSync(join(ROOT, RECOVERY_FILE), "utf8");
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
    const page = createContext({});
    runInContext(script, page);
    for (const inv of deployment.invoices) {
      const offline = page.paidmarkMuxedAddress(ESCROW, inv.invoiceId);
      assert.equal(offline, deriveInvoiceAddress(ESCROW, inv.invoiceId));
      assert.equal(offline, inv.muxedAddress);
      const raw = StrKey.decodeMuxedContract(offline);
      assert.equal(Buffer.from(raw.subarray(0, 32)).toString("hex"), Buffer.from(StrKey.decodeContract(ESCROW)).toString("hex"));
      assert.equal(Buffer.from(raw.subarray(32)).readBigUInt64BE(0), BigInt(inv.invoiceId));
    }
    const cmds = page.recoveryCommands(deployment, ESCROW, OPEN_INVOICE, "rescuer");
    assert.equal(
      cmds.refund,
      `stellar contract invoke --id ${ESCROW} --source-account rescuer --rpc-url ${deployment.rpcUrl} --network-passphrase "${deployment.networkPassphrase}" --send=yes -- refund_expired --invoice_id ${OPEN_INVOICE}`,
    );
  });
});

describe("SEP-0007 and accounting exports against live invoices", () => {
  it("builds a memo-less web+stellar:pay URI for the open invoice's W... address", async () => {
    const { body } = await json(`/api/invoices/${OPEN_INVOICE}`);
    const amount = stroopsToSep7Amount(body.invoice.funded_amount);
    const uri = buildSep0007PayUri({ destination: body.invoice.muxedAddress, amount, networkPassphrase: TESTNET.networkPassphrase });
    assert.ok(uri.startsWith(`web+stellar:pay?destination=${body.invoice.muxedAddress}&amount=${amount}&network_passphrase=`));
    assert.doesNotMatch(uri, /memo/);
    assert.deepEqual(parseSep0007PayUri(uri), { destination: body.invoice.muxedAddress, amount, network_passphrase: TESTNET.networkPassphrase });
    assert.throws(() => buildSep0007PayUri({ destination: ESCROW.slice(0, -1) + "A", amount }), /destination/);
  });

  it("bookkeeping, receipt and tax summary CSVs reconcile to the stroop for completed #1001", async () => {
    const id = deployment.invoices[0].invoiceId;
    const { body: d } = await json(`/api/invoices/${id}`);
    assert.equal(d.invoice.status, "Completed");
    const book = bookkeepingCsv([{ invoice: d.invoice, receipts: d.receipts, fundingTxHash: d.txs.funding, releaseTxHashes: d.txs.releases }]).trimEnd().split("\n");
    assert.equal(book[0], BOOKKEEPING_COLUMNS.join(","));
    assert.equal(book.length, 1 + 1 + d.receipts.length);
    const released = book.slice(1).reduce((a, l) => a + BigInt(l.split(",")[9]), 0n);
    assert.equal(released, BigInt(d.invoice.funded_amount));
    const receipt = receiptToCsv({
      invoiceId: d.invoice.id,
      reference: d.invoice.reference,
      escrowContractId: ESCROW,
      muxedAddress: d.invoice.muxedAddress,
      network: "Stellar Testnet (Protocol 30)",
      invoiceCurrency: d.invoice.invoice_currency,
      invoiceAmountE7: d.invoice.invoice_amount_e7,
      paySymbol: d.invoice.pay_symbol,
      fundedAmount: d.invoice.funded_amount,
      lockedFxRateE7: d.invoice.locked_fx_rate_e7,
      lockedPayUsdE7: d.invoice.locked_pay_usd_e7,
      fundedLedger: d.invoice.funded_ledger,
      status: d.invoice.status,
      milestones: d.receipts.map((r) => ({
        milestoneIndex: r.milestone_index,
        label: r.label,
        payoutAmount: r.payout_amount,
        payoutUsdE7: r.payout_usd_e7,
        releasedAt: Number(r.released_at),
        releasedLedger: r.released_ledger,
        txHash: d.txs.releases[String(r.milestone_index)],
        payouts: r.payouts,
      })),
    });
    const payoutRows = receipt.trimEnd().split("\n").slice(1);
    assert.equal(payoutRows.length, d.receipts.reduce((a, r) => a + r.payouts.length, 0));
    assert.ok(payoutRows.every((l) => l.includes(d.invoice.muxedAddress)));
    const roles = { taxVaults: [deployment.accounts.taxVault], studioOps: [deployment.accounts.studioOps] };
    const s = taxSplitSummary([{ invoice: d.invoice, receipts: d.receipts }], roles);
    assert.equal(s.invariantHolds, true);
    assert.equal(s.strandedStroops, 0n);
    const a = s.assets[0];
    assert.equal(a.routed.contractor + a.routed.tax + a.routed.studio, BigInt(d.invoice.funded_amount));
    const tax = taxSummaryCsv(s).trimEnd().split("\n");
    assert.equal(tax[0], TAX_SUMMARY_COLUMNS.join(","));
    assert.ok(tax[1].startsWith(`Invoice,${id},Completed,XLM,`));
  });
});

describe("verified receipts, live stats and heartbeat", () => {
  it(`GET /api/invoices/${COMPLETED_INVOICE}/receipt returns a SHA-256 that this process recomputes from on-chain reads`, async () => {
    const { status, body } = await json(`/api/invoices/${COMPLETED_INVOICE}/receipt`);
    assert.equal(status, 200);
    assert.equal(body.algorithm, "SHA-256");
    assert.match(body.sha256, /^[0-9a-f]{64}$/);
    assert.equal(await sha256Hex(body.canonicalJson), body.sha256);
    const { body: d } = await json(`/api/invoices/${COMPLETED_INVOICE}`);
    const local = canonicalReceipt(d.invoice, d.receipts, ESCROW);
    assert.equal(canonicalJson(local), body.canonicalJson);
    assert.equal(local.muxedAddress, deployment.invoices[0].muxedAddress);
    assert.equal(local.fundedStroops, d.invoice.funded_amount);
    assert.ok(body.txs.funding, "no funding tx hash");
    assert.equal(Object.keys(body.txs.releases).length, 2);
    const tampered = { ...local, fundedStroops: String(BigInt(local.fundedStroops) + 1n) };
    assert.notEqual(await fingerprintOf(tampered), body.sha256);
  });

  it("GET /api/invoices/:id/receipt refuses Draft invoices (409) and invalid ids (400)", async () => {
    const { body: state } = await json("/api/state");
    const draft = state.invoices.find((i) => i.status === "Draft");
    if (draft) {
      const r = await json(`/api/invoices/${draft.id}/receipt`);
      assert.equal(r.status, 409);
      assert.equal(r.body.code, "ReceiptNotAvailable");
    }
    assert.equal((await json("/api/invoices/abc/receipt")).status, 400);
  });

  it("GET /api/stats returns live totals, the 0-stranded invariant, TTL status and a verifiable SHA-256", { timeout: 90_000 }, async () => {
    const { status, body } = await json("/api/stats");
    assert.equal(status, 200);
    const s = body.snapshot;
    assert.equal(await fingerprintOf(s), body.sha256);
    assert.ok(s.passkeyAccounts >= 2, `only ${s.passkeyAccounts} passkey accounts`);
    assert.ok(s.invoices.total >= deployment.invoices.length && s.invoices.completed >= 1);
    assert.ok(BigInt(s.totalSettledUsdE7) > 0n);
    assert.equal(s.strandedStroops, "0");
    assert.ok(s.escrowBalance.every((b) => b.invariantHolds), JSON.stringify(s.escrowBalance));
    assert.equal(s.ttl.status, "OK");
    assert.match(s.ttl.estimatedExpiry, /^2027-/);
    assert.match(s.reflector.fingerprint, /^[0-9a-f]{64}$/);
    assert.ok(body.heartbeat.recorded >= 15);
    assert.equal(body.heartbeat.validFingerprints, body.heartbeat.runs.length);
  });

  it("POST /api/stats/check runs a live 7/7 heartbeat with a valid fingerprint and 0 XLM spent", { timeout: 60_000 }, async () => {
    const { status, body } = await post("/api/stats/check");
    assert.equal(status, 200);
    assert.equal(body.total, 7);
    assert.equal(body.passed, 7, JSON.stringify(body.checks.filter((c) => !c.pass)));
    assert.equal(body.xlmSpent, "0");
    assert.equal(await verifyHeartbeatRun(body), true);
    const after = await json("/api/stats");
    assert.ok(after.body.heartbeat.session >= 1);
  });

  it("deployments/live-runs.json holds at least 15 passing live runs with valid SHA-256 fingerprints", async () => {
    const file = JSON.parse(readFileSync(join(ROOT, "deployments", "live-runs.json"), "utf8"));
    assert.equal(file.escrowContractId, ESCROW);
    assert.ok(file.runs.length >= 15, `${file.runs.length} runs`);
    assert.equal(await fingerprintOf(file.runs), file.fingerprint);
    for (const run of file.runs) {
      assert.equal(await verifyHeartbeatRun(run), true, `run ${run.run} fingerprint`);
      assert.equal(run.pass, true, `run ${run.run} failed`);
      assert.equal(run.xlmSpent, "0");
      assert.ok(run.ledger > deployment.deployedAtLedger);
    }
    assert.equal(new Set(file.runs.map((r) => r.fingerprint)).size, file.runs.length);
  });

  it("serves /?view=stats and /?receipt=1001 with the stats, receipt, savings and Plain / Technical UI", async () => {
    for (const path of ["/?view=stats", `/?receipt=${COMPLETED_INVOICE}`, "/?mode=technical"]) {
      const res = await fetch(base + path);
      assert.equal(res.status, 200);
      assert.ok((await res.text()).includes('<div id="root">'));
    }
    const html = await (await fetch(`${base}/?receipt=${COMPLETED_INVOICE}`)).text();
    const { js } = await pageScripts(base, html);
    for (const needle of [
      "Verify SHA-256 in Browser",
      "RECEIPT INTEGRITY VERIFIED",
      "Share Verified Receipt",
      "Verify Stats SHA-256",
      "Run Live Check Now",
      "STATS INTEGRITY VERIFIED",
      "Cross-Border Fee & FX Savings Calculator",
      "Your client pays.",
      "The file opens.",
      "Issue with my Passkey (On-Chain Seller Identity, 0 XLM Fee)",
      "Cancel Invoice with my Passkey (0 XLM Fee)",
      "Approve & Release Milestone with My Passkey (0 XLM Fee)",
      "Approve & Release as Demo Client (Server Test Key, 0 XLM Fee)",
      "Try with your own Passkey (Be the Client)",
      "Copy CLI Command",
      "0% protocol FX markup (excludes third-party fiat on/off-ramp fees)",
      "Bill a client of your own",
      "Live Stats",
    ]) {
      assert.ok(js.includes(needle), `bundle is missing "${needle}"`);
    }
  });

  it("the savings calculator prices 2,500 EUR with live Reflector rates: Paidmark keeps what a wire costs, nothing negative", async () => {
    const { body: state } = await json("/api/state");
    const s = calculateRailSavings({ currency: "EUR", amount: "2500", eurUsdE7: state.fx.eur_usd_e7, usdcUsdE7: state.fx.usdc_usd_e7, xlmUsdE7: state.fx.xlm_usd_e7 });
    assert.equal(s.valid, true);
    assert.equal(s.rails.paidmark.totalCostUsd, 0);
    // $5 and 2.95% in the exchange rate, the bank quote named in the calculator.
    const wire = 5 + 0.0295 * 2500 * (Number(state.fx.eur_usd_e7) / 1e7);
    assert.ok(Math.abs(s.keepMoreUsd - wire) < 0.02, `keeps ${s.keepMoreUsd}, a wire costs ${wire}`);
    const quote = await json("/api/quote?currency=EUR&amount=2500&pay=XLM");
    const diff = BigInt(s.xlmPreviewStroops) - BigInt(quote.body.pay_amount_stroops);
    // Same prices give the same stroops; a Reflector tick between the two reads moves it slightly.
    assert.ok((diff < 0n ? -diff : diff) * 100n <= BigInt(quote.body.pay_amount_stroops), `preview ${s.xlmPreviewStroops} vs quote ${quote.body.pay_amount_stroops}`);
  });

  it("the contract refuses the recorded income proof for any other amount", async () => {
    const statement = await json("/api/income/statements/1");
    assert.equal(statement.status, 200);
    assert.ok(statement.body.minPayers >= 2, `the statement speaks of ${statement.body.minPayers} payer`);
    assert.equal(statement.body.contractId, deployment.contracts.income.contractId);
    const page = await fetch(`${base}/?view=proof&id=1`);
    assert.ok(!page.headers.get("content-security-policy").includes("wasm-unsafe-eval"));
    const curvePoint = { a: `${"0".repeat(63)}1${"0".repeat(63)}2`, b: "0".repeat(256), c: `${"0".repeat(63)}1${"0".repeat(63)}2` };
    const { root } = (await json(`/api/income/openings/${incomeOwner(DEMO_INCOME_SECRET)}`)).body;
    // A proof made of points of the curve, and one of bytes that are no points at all.
    for (const proof of [curvePoint, { ...curvePoint, a: "11".repeat(64) }]) {
      const res = await fetch(`${base}/api/income/check`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ minUsdE7: "10000000", since: statement.body.since, minPayers: 1, nullifier: "7", purposeHex: statement.body.purposeHex, root, proof }),
      });
      const said = await res.json();
      assert.deepEqual([res.status, said.accepted], [200, false], JSON.stringify(said));
    }
  });

  it("every view fits within 360, 390 and 768 px viewports without horizontal overflow", { timeout: 120_000, skip: !findChromeBinary() && "this machine has no Chrome (CHROME_PATH names one)" }, async () => {
    const routes = [
      "/",
      "/?tab=passkey",
      "/?tab=invoice",
      "/?tab=escrow",
      "/?tab=escrow&mode=technical",
      "/?tab=proofs",
      "/?view=work",
      "/?view=stats",
      "/?view=check",
      "/?view=recover",
      "/?view=income",
      "/?view=proof&id=1",
      `/?receipt=${COMPLETED_INVOICE}`,
      `/?invoice=${OPEN_INVOICE}`,
    ];
    const out = await checkMobileViewports(base, routes, [360, 390, 768]);
    assert.equal(out.checked, routes.length * 3);
  });
});