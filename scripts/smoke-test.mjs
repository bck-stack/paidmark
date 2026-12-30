#!/usr/bin/env node
/**
 * Live Testnet smoke test for the Paidmark API and web host.
 *
 * Starts apps/api on a free ephemeral port (unless --url is given), then
 * checks health, state, quote, the 5-second self-test, the 0-CDN offline
 * refund exit page at /recovery, a passkey deployment, on-chain WebAuthn
 * verification, and a full invoice lifecycle: create, fund through the
 * CAP-84 W... address with a passkey signature, release both milestones with
 * passkey-signed, fee-bumped transactions, receipts and refund guard. It also
 * pays a fresh invoice the external wallet way (SEP-0007 URI, plain
 * memo-less transfer to the payer's deposit box, fund_from_box) and checks
 * the tax and split summary invariant (0 stroops stranded). Additional checks
 * cover the live USDC showcase invoice (EUR -> USDC, recipients able to
 * receive USDC), the passkey seller identity flow (create_invoice and
 * cancel_invoice signed by the passkey account as creator, fee-bumped),
 * /api/stats (SHA-256 snapshot, 0-stranded escrow invariant, TTL),
 * POST /api/stats/check, the SHA-256 receipt at /api/invoices/:id/receipt,
 * the /?view=stats and /?receipt=<id> routes and deployments/live-runs.json.
 * Before fund-demo it tops the demo payer passkey account up to >= 500 XLM
 * from the local sponsor in .env (Friendbot merge into the sponsor first
 * when the sponsor runs low), so fund-demo never runs dry.
 *
 * It also checks the 3-key role separation (fee sponsor, escrow arbiter and
 * recovery guardian are distinct), the dual-oracle health (Reflector fiat
 * EUR/USD, Chainlink and RedStone), the SDF Test Anchor discovery (SEP-45 / SEP-24),
 * live CCTP domain 27 reachability, the embeddable Pay with Paidmark button,
 * and a live refund_unallocated_deposit of an underpaid direct W... transfer.
 *
 * The arbiter-signed checks need the API's arbiter key to be the deployed
 * escrow arbiter (PAIDMARK_ARBITER_SECRET in .env). Without it (a fresh
 * clone, zero secrets) the suite instead checks that reconcile answers 409
 * ArbiterNotManaged and that a draft cancels only with its cancelCode, and
 * reports the arbiter-signed check as SKIP without failing.
 *
 * Usage: node scripts/smoke-test.mjs [--url http://127.0.0.1:8788] [--skip-lifecycle]
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Keypair,
  TESTNET,
  PaidmarkStellar,
  RECOVERY_TRIAL_SECS,
  auditRecoveryHtml,
  ensureXlmBalance,
  errorMessage,
  buildSep0007PayUri,
  deriveDepositBoxAddress,
  bytesToHex,
  canonicalJson,
  canonicalReceipt,
  fingerprintOf,
  sha256Hex,
  verifyHeartbeatRun,
  createSoftwarePasskey,
  deriveInvoiceAddress,
  hexToBytes,
  isLowS,
  parseSep0007PayUri,
  sigDataToJson,
  signWithSoftwarePasskey,
  stroopsToSep7Amount,
  taxSplitSummary,
} from "../packages/sdk/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const urlFlag = args.indexOf("--url");
const skipLifecycle = args.includes("--skip-lifecycle");
/** Demo payer floor kept by the smoke test (stroops). */
const DEMO_PAYER_MIN = 500n * 10_000_000n;
const DEMO_PAYER_TARGET = 600n * 10_000_000n;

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

/** KEY=VALUE pairs from .env (real env vars win); values never printed. */
function localEnv() {
  const out = {};
  const file = join(ROOT, ".env");
  if (existsSync(file)) {
    for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(raw);
      if (m && !raw.trim().startsWith("#")) out[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, "$2");
    }
  }
  return { ...out, ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("PAIDMARK_"))) };
}
// Port 0 lets the OS pick a free port; the API logs the real one.
const PORT = Number(process.env.SMOKE_PORT ?? 0);
let base = urlFlag >= 0 ? args[urlFlag + 1] : "";

let passed = 0;
let failed = 0;
let skipped = 0;
const results = [];
/** Records a check that cannot run in this environment; it never fails the suite. */
function skip(name, reason) {
  skipped++;
  results.push({ name, ok: true, skipped: true, ms: 0, detail: reason });
  console.log(`SKIP  ${name}  (${reason})`);
}
async function check(name, fn) {
  const t = Date.now();
  try {
    const detail = await fn();
    passed++;
    results.push({ name, ok: true, ms: Date.now() - t, detail });
    console.log(`PASS  ${name}${detail ? `  (${detail})` : ""}  ${Date.now() - t} ms`);
  } catch (e) {
    failed++;
    results.push({ name, ok: false, ms: Date.now() - t, detail: errorMessage(e) });
    console.log(`FAIL  ${name}: ${errorMessage(e)}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function api(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, headers: res.headers };
}
async function ok(method, path, body) {
  const r = await api(method, path, body);
  if (r.status !== 200) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}

let child = null;
async function startServer() {
  child = spawn(process.execPath, [join(ROOT, "apps", "api", "dist", "index.js")], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  // A server that stops by itself is a finding of its own: say so, with its last words.
  child.on("exit", (code) => code !== null && console.error(`the API stopped with exit code ${code}:\n${output.slice(-3000)}`));
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const port = /Paidmark on http:\/\/localhost:(\d+)/.exec(output)?.[1];
    const url = port && `http://127.0.0.1:${port}`;
    if (url) {
      try {
        const r = await fetch(`${url}/api/health`);
        if (r.ok) {
          base = url;
          return;
        }
      } catch {
        /* not up yet */
      }
    }
    if (child.exitCode !== null) break;
  }
  throw new Error(`API did not start:\n${output}`);
}

async function main() {
  if (urlFlag < 0) await startServer();
  console.log(`Paidmark smoke test against ${base}\n`);

  let health;
  await check("GET /api/health reports Protocol 30 Testnet", async () => {
    health = await ok("GET", "/api/health");
    assert(health.ok === true && health.protocolVersion === 30 && health.network === "testnet", "bad health");
    assert(/^C[A-Z2-7]{55}$/.test(health.contracts.escrow), "escrow id missing");
    return `escrow ${health.contracts.escrow.slice(0, 8)}...`;
  });

  let state;
  await check("GET /api/state returns live ledger, Reflector prices and proofs", async () => {
    state = await ok("GET", "/api/state");
    assert(state.ledger.protocolVersion >= 30, "protocol < 30");
    assert(Number(state.fx.eur_usd_e7) > 0 && Number(state.fx.xlm_usd_e7) > 0, "missing prices");
    assert(state.deployment.proofs.length >= 8, "fewer than 8 proofs");
    assert(state.invoices.some((i) => i.status === "Completed"), "no Completed invoice");
    assert(state.invoices.some((i) => i.status === "Funded" || i.status === "PartiallyReleased"), "no active funded invoice");
    return `ledger ${state.ledger.sequence}, ${state.invoices.length} invoices, ${state.deployment.proofs.length} proofs`;
  });

  // Only the deployed escrow arbiter can sign reconcile_direct_muxed_deposit
  // and refund_unallocated_deposit. A fresh clone without .env runs an
  // ephemeral arbiter key, so the arbiter-signed checks become a guard check.
  const arbiterManaged = Boolean(
    health?.arbiterPublicKey && state?.deployment?.accounts?.escrowArbiter && health.arbiterPublicKey === state.deployment.accounts.escrowArbiter,
  );
  console.log(
    arbiterManaged
      ? "      API arbiter key is the deployed escrow arbiter: running the arbiter-signed checks"
      : "      API arbiter key is not the deployed escrow arbiter (no .env): arbiter-signed checks are skipped",
  );

  await check("3-key role separation: fee sponsor, escrow arbiter and recovery guardian are distinct", async () => {
    const r = health.roles;
    assert(health.roleSeparation === true && r?.roleSeparation === true, "roleSeparation is not true");
    assert(new Set([r.feeSponsor, r.escrowArbiter, r.recoveryGuardian]).size === 3, "keys are not distinct");
    assert(state.roles?.escrowArbiter === r.escrowArbiter, "/api/state roles differ from /api/health");
    if (arbiterManaged) {
      const d = state.deployment.roleSeparation;
      assert(d?.escrowArbiter === r.escrowArbiter && d?.recoveryGuardian === r.recoveryGuardian && d?.feeSponsor === r.feeSponsor, "API keys differ from the deployed roles");
    }
    return `sponsor ${r.feeSponsor.slice(0, 6)}..., arbiter ${r.escrowArbiter.slice(0, 6)}..., guardian ${r.recoveryGuardian.slice(0, 6)}...`;
  });

  await check("Two sources for every price: Reflector against Chainlink (EUR) and RedStone (XLM, USDC), no divergence", async () => {
    const fx = state.fx;
    assert(Number(fx.eur_usd_e7) > 9_000_000 && Number(fx.eur_usd_e7) < 13_000_000, `EUR/USD ${fx.eur_usd_e7} out of range`);
    assert(fx.diverged === false, "Reflector and its second source diverge");
    assert(Number(fx.max_deviation_bps) === 200, `max_deviation_bps ${fx.max_deviation_bps}`);
    assert(fx.secondary_eur_fresh === true, "the Chainlink EUR price is not fresh");
    return `EUR/USD $${(Number(fx.eur_usd_e7) / 1e7).toFixed(4)}, Chainlink $${(Number(fx.secondary_eur_usd_e7) / 1e7).toFixed(4)} (${fx.eur_deviation_bps} bps), RedStone XLM $${(Number(fx.secondary_xlm_usd_e7) / 1e7).toFixed(4)} (${fx.xlm_deviation_bps} bps, ${fx.secondary_fresh ? "fresh" : "not fresh: skipped"})`;
  });

  await check("SDF Test Anchor: live stellar.toml SEP-45 endpoint and SEP-24 USDC deposit and withdraw", async () => {
    const a = await ok("GET", "/api/anchor/info");
    assert(a.toml.webAuthForContractsEndpoint === "https://testanchor.stellar.org/sep45/auth" && /^C[A-Z2-7]{55}$/.test(a.toml.webAuthContractId ?? ""), "no SEP-45 endpoint");
    assert(a.sep24?.deposit?.enabled && a.sep24?.withdraw?.enabled, "USDC deposit or withdraw disabled");
    return `SEP-45 ${a.toml.webAuthContractId.slice(0, 6)}..., USDC ${a.sep24.deposit.min_amount} to ${a.sep24.deposit.max_amount}`;
  });

  await check("Circle CCTP: TokenMessengerMinter, MessageTransmitter and CctpForwarder live on domain 27", async () => {
    const c = await ok("GET", "/api/cctp/config");
    assert(c.live.reachable === true && c.live.localDomain === 27 && c.live.messengerPaused === false, `CCTP not reachable: ${JSON.stringify(c.live)}`);
    assert(/^0x[0-9a-f]{64}$/.test(c.cctpForwarderBytes32), "bad forwarder bytes32");
    return `domain ${c.live.localDomain}, forwarder ${c.cctpForwarder.slice(0, 6)}...`;
  });

  await check("Embeddable Pay with Paidmark button: 0-dependency script served cross-origin", async () => {
    const r = await fetch(base + "/embed/paidmark-button.js");
    const js = await r.text();
    assert(r.ok && /javascript/.test(r.headers.get("content-type") ?? "") && r.headers.get("access-control-allow-origin") === "*", "not served as cross-origin JS");
    assert(js.includes("/?invoice=") && !/innerHTML|https?:\/\//.test(js), "script is not dependency-free");
    assert(js.match(/fetch\(/g)?.length === 1 && js.includes("/embed/locked/"), "script asks for more than the card of a locked file");
    return `${js.length} bytes`;
  });

  await check("GET /api/quote runs a live fx-guard quote", async () => {
    const q = await ok("GET", "/api/quote?currency=EUR&amount=100&pay=XLM");
    assert(BigInt(q.pay_amount_stroops) > 0n, "zero quote");
    return `100 EUR = ${(Number(q.pay_amount_stroops) / 1e7).toFixed(4)} XLM`;
  });

  await check("GET /api/quote rejects invalid input with 400", async () => {
    const r = await api("GET", "/api/quote?currency=GBP&amount=-1&pay=BTC");
    assert(r.status === 400 && r.json.code === "ValidationError", `got ${r.status}`);
  });

  await check("POST /api/self-test passes 5/5 checks with 0 XLM spent", async () => {
    const st = await ok("POST", "/api/self-test");
    assert(st.total === 5 && st.passed === 5, JSON.stringify(st.checks.filter((c) => !c.pass)));
    assert(st.xlmSpent === "0", "self-test spent XLM");
    return `${st.passed}/${st.total} in ${st.elapsedMs} ms`;
  });

  await check("GET /api/invoices/:id reads a completed invoice with receipts", async () => {
    const id = state.deployment.invoices[0].invoiceId;
    const d = await ok("GET", `/api/invoices/${id}`);
    assert(d.invoice.status === "Completed", d.invoice.status);
    assert(d.receipts.length === 2, "expected 2 receipts");
    const total = d.receipts.flatMap((r) => r.payouts).reduce((a, p) => a + BigInt(p.amount), 0n);
    assert(total === BigInt(d.invoice.funded_amount), "payouts do not sum to funded amount");
    assert(d.invoice.muxedAddress.startsWith("W"), "no W address");
    return `#${id} paid out ${total} stroops with 0 dust`;
  });

  await check("GET /api/invoices/999999 returns 404", async () => {
    const r = await api("GET", "/api/invoices/999999");
    assert(r.status === 404, `got ${r.status}`);
  });

  await check("Client checkout route /?invoice=<open invoice> serves the checkout view for a Funded invoice", async () => {
    const open = state.deployment.invoices.find((i) => i.expectedStatus === "Funded" && /Website Rebuild/.test(i.reference)) ?? state.deployment.invoices[2];
    const res = await fetch(`${base}/?invoice=${open.invoiceId}`);
    const html = await res.text();
    assert(res.ok && html.includes('<div id="root">'), "checkout route did not serve index.html");
    const { js } = await pageScripts(base, html);
    for (const needle of [
      "checkout-view",
      "No memo required (CAP-84)",
      "Approve & Release Milestone with My Passkey (0 XLM Fee)",
      "Approve & Release as Demo Client (Server Test Key, 0 XLM Fee)",
      "Try with your own Passkey (Be the Client)",
      "Create & Open 2 EUR -> USDC Invoice for My Passkey",
      "Copy CLI Command",
      "Open Full Studio",
      "Any Stellar Wallet",
      "No wallet? Let the demo wallet pay",
      "Match my W... transfer",
      "Tax & Split Summary",
      "Export Tax & Split Summary CSV",
      "Download Offline Recovery HTML",
    ]) {
      assert(js.includes(needle), `bundle is missing "${needle}"`);
    }
    const d = await ok("GET", `/api/invoices/${open.invoiceId}`);
    assert(d.invoice.status === "Funded" || d.invoice.status === "PartiallyReleased", `#${open.invoiceId} is ${d.invoice.status}`);
    assert(d.invoice.muxedAddress === open.muxedAddress, "W address does not match deployments/testnet.json");
    return `#${open.invoiceId} ${d.invoice.status}, ${d.invoice.muxedAddress.slice(0, 10)}...`;
  });

  await check("USDC showcase /?invoice=<id> is a Funded EUR -> USDC invoice with 2 unreleased milestones whose recipients can all receive USDC", async () => {
    const showcase = state.deployment.invoices.find((i) => i.payAsset === "USDC");
    assert(showcase, "no USDC showcase invoice in deployments/testnet.json");
    const res = await fetch(`${base}/?invoice=${showcase.invoiceId}`);
    assert(res.ok && (await res.text()).includes('<div id="root">'), "checkout route did not serve index.html");
    const d = await ok("GET", `/api/invoices/${showcase.invoiceId}`);
    const inv = d.invoice;
    assert(inv.pay_symbol === "USDC" && inv.pay_token === state.deployment.references.usdcSac, `#${showcase.invoiceId} settles in ${inv.pay_symbol}`);
    assert(inv.invoice_currency === "EUR", `#${showcase.invoiceId} is billed in ${inv.invoice_currency}`);
    assert(inv.muxedAddress === showcase.muxedAddress, "W address does not match deployments/testnet.json");
    if (inv.status === "Completed") {
      // Visitors may release both milestones; the checkout then offers a fresh USDC demo invoice.
      const paid = d.receipts.flatMap((r) => r.payouts).reduce((a, p) => a + BigInt(p.amount), 0n);
      assert(paid === BigInt(inv.funded_amount), "released USDC left dust");
      return `#${showcase.invoiceId} already released by a visitor: ${paid} USDC stroops paid out, 0 dust`;
    }
    assert(inv.status === "Funded" || inv.status === "PartiallyReleased", `#${showcase.invoiceId} is ${inv.status}`);
    const g = inv.splits.filter((s) => s.recipient.startsWith("G"));
    for (const s of g) {
      const acct = await (await fetch(`${TESTNET.horizonUrl}/accounts/${s.recipient}`)).json();
      assert(acct.balances?.some((b) => b.asset_code === "USDC"), `${s.recipient} has no USDC trustline`);
    }
    return `#${showcase.invoiceId} ${inv.status}, ${(Number(inv.funded_amount) / 1e7).toFixed(4)} USDC locked, ${inv.released.filter((r) => !r).length} milestones open, ${g.length} G... recipients with USDC trustlines`;
  });

  await check("Demo passkey accounts are RP-ID pinned and the factory salt binds the public key", async () => {
    const pin = state.deployment.rpIdPinning;
    assert(pin && /^[0-9a-f]{64}$/.test(pin.rpIdHash), "no rpIdPinning record");
    assert(pin.wrongOriginRejection === "RpIdMismatch", `wrong-origin rejection was ${pin.wrongOriginRejection}`);
    for (const part of ["public_key", "rp_id_hash", "guardian", "recovery_delay_secs", "require_verification"]) assert(pin.accountSalt.includes(part), `the address does not depend on ${part}`);
    const proof = state.deployment.proofs.find((p) => p.txHash === pin.proofTx);
    assert(proof, "RP-ID proof tx missing from proofs");
    return `${pin.rpId} sha256 ${pin.rpIdHash.slice(0, 10)}..., proof ${pin.proofTx.slice(0, 10)}...`;
  });

  await check("GET /recovery serves the 0-CDN offline refund exit with a default-src 'none' CSP", async () => {
    const res = await fetch(`${base}/recovery`);
    const html = await res.text();
    assert(res.ok, `got ${res.status}`);
    assert(/^default-src 'none'/.test(res.headers.get("content-security-policy") ?? ""), "recovery CSP header is not default-src 'none'");
    const audit = auditRecoveryHtml(html);
    assert(audit.ok, `recovery page loads external resources: ${JSON.stringify(audit)}`);
    const escrow = state.deployment.contracts.escrow.contractId;
    for (const inv of state.deployment.invoices) {
      assert(html.includes(inv.muxedAddress) && inv.muxedAddress === deriveInvoiceAddress(escrow, inv.invoiceId), `#${inv.invoiceId} W... missing or wrong`);
    }
    assert(html.includes("refund_expired") && html.includes(escrow), "refund command or escrow id missing");
    return `${audit.externalScripts} external scripts, ${audit.cdnUrls.length} CDN URLs, ${state.deployment.invoices.length} W... addresses`;
  });

  await check("POST /api/invoices/:id/reconcile refuses a non-Draft invoice (409)", async () => {
    const id = state.deployment.invoices[0].invoiceId;
    const r = await api("POST", `/api/invoices/${id}/reconcile`, {});
    assert(r.status === 409 && r.json.code === "InvalidInvoiceState", `got ${r.status} ${JSON.stringify(r.json)}`);
    const bad = await api("POST", `/api/invoices/${id}/fund-from-box`, { mode: "steal" });
    assert(bad.status === 400, `invalid deposit box mode got ${bad.status}`);
    return r.json.error;
  });

  await check("GET /api/stats returns a verifiable SHA-256 snapshot with 0 stroops stranded and TTL OK", async () => {
    const s = await ok("GET", "/api/stats");
    assert((await fingerprintOf(s.snapshot)) === s.sha256, "stats SHA-256 does not match the snapshot");
    assert(s.snapshot.strandedStroops === "0", `stranded ${s.snapshot.strandedStroops}`);
    assert(s.snapshot.escrowBalance.every((b) => b.invariantHolds), "tracked balance differs from held");
    assert(s.snapshot.ttl.status === "OK", `TTL ${s.snapshot.ttl.status}`);
    assert(s.snapshot.passkeyAccounts >= 2, "passkey account count missing");
    assert(s.heartbeat.recorded >= 15 && s.heartbeat.validFingerprints === s.heartbeat.runs.length, "heartbeat runs missing or invalid");
    return `${s.snapshot.passkeyAccounts} passkey accounts, ${s.snapshot.invoices.total} invoices, $${(Number(s.snapshot.totalSettledUsdE7) / 1e7).toFixed(2)} settled, TTL to ${s.snapshot.ttl.estimatedExpiry.slice(0, 10)}`;
  });

  await check("POST /api/stats/check runs a live 7/7 heartbeat with a valid fingerprint (0 XLM)", async () => {
    const run = await ok("POST", "/api/stats/check");
    assert(run.pass && run.passed === 7 && run.total === 7, JSON.stringify(run.checks.filter((c) => !c.pass)));
    assert(await verifyHeartbeatRun(run), "fingerprint invalid");
    return `ledger ${run.ledger}, ${run.elapsedMs} ms, ${run.passkey.method}`;
  });

  await check("GET /api/invoices/:id/receipt SHA-256 matches a receipt rebuilt from on-chain reads", async () => {
    const id = state.deployment.invoices[0].invoiceId;
    const r = await ok("GET", `/api/invoices/${id}/receipt`);
    const d = await ok("GET", `/api/invoices/${id}`);
    const local = canonicalReceipt(d.invoice, d.receipts, state.deployment.contracts.escrow.contractId);
    assert(canonicalJson(local) === r.canonicalJson, "canonical JSON differs");
    assert((await sha256Hex(r.canonicalJson)) === r.sha256, "SHA-256 differs");
    return `#${id} sha256 ${r.sha256.slice(0, 16)}...`;
  });

  await check("deployments/live-runs.json holds >= 15 passing runs with valid SHA-256 fingerprints", async () => {
    const file = JSON.parse(readFileSync(join(ROOT, "deployments", "live-runs.json"), "utf8"));
    assert(file.runs.length >= 15, `${file.runs.length} runs`);
    for (const run of file.runs) assert(run.pass && (await verifyHeartbeatRun(run)), `run ${run.run} invalid`);
    assert((await fingerprintOf(file.runs)) === file.fingerprint, "file fingerprint differs");
    return `${file.runs.length} runs, ledgers ${file.runs[0].ledger} to ${file.runs.at(-1).ledger}`;
  });

  await check("Routes /?view=stats and /?receipt=<id> serve the stats, receipt and savings UI", async () => {
    const html = await (await fetch(`${base}/?view=stats`)).text();
    const receiptHtml = await (await fetch(`${base}/?receipt=${state.deployment.invoices[0].invoiceId}`)).text();
    assert(html.includes('<div id="root">') && receiptHtml.includes('<div id="root">'), "SPA not served");
    const { js } = await pageScripts(base, html);
    for (const needle of ["Verify SHA-256 in Browser", "Verify Stats SHA-256", "Run Live Check Now", "Share Verified Receipt", "Cross-Border Fee & FX Savings Calculator", "Your client pays.", "The file opens."]) {
      assert(js.includes(needle), `bundle is missing "${needle}"`);
    }
  });

  if (!skipLifecycle) {
    const user = await createSoftwarePasskey("paidmark.local");
    let account;
    await check("POST /api/passkey/deploy deploys a passkey smart account gaslessly", async () => {
      const r = await ok("POST", "/api/passkey/deploy", {
        credentialIdHex: bytesToHex(user.credentialId),
        publicKeyHex65: bytesToHex(user.publicKey),
        fundTestXlm: true,
        rpId: user.rpId,
      });
      account = r.accountAddress;
      assert(/^C/.test(account) && r.txHash, "no account");
      assert(r.tx.feeBumped && r.tx.userFeeStroops === 0, "not fee bumped");
      assert(/^[0-9a-f]{64}$/.test(r.rpIdHashHex ?? ""), "account was not RP-ID pinned");
      return `${account.slice(0, 8)}... tx ${r.txHash.slice(0, 10)}..., sponsor paid ${r.feeSponsoredStroops} stroops`;
    });

    await check("POST /api/passkey/verify verifies a W3C assertion on-chain", async () => {
      const challenge = crypto.getRandomValues(new Uint8Array(32));
      const sig = await signWithSoftwarePasskey(user, challenge);
      assert(isLowS(sig.signature), "high-S signature");
      const r = await ok("POST", "/api/passkey/verify", {
        accountAddress: account,
        challengeHex32: bytesToHex(challenge),
        ...sigDataToJson(sig),
      });
      assert(r.verified === true, "not verified");
      return `${r.cpuInstructions} CPU instructions`;
    });

    await check("POST /api/passkey/verify rejects a tampered assertion", async () => {
      const challenge = crypto.getRandomValues(new Uint8Array(32));
      const sig = await signWithSoftwarePasskey(user, challenge);
      const other = crypto.getRandomValues(new Uint8Array(32));
      const r = await api("POST", "/api/passkey/verify", {
        accountAddress: account,
        challengeHex32: bytesToHex(other),
        ...sigDataToJson(sig),
      });
      assert(r.status === 422, `got ${r.status}`);
      return r.json.error.slice(0, 60);
    });

    await check("POST /api/passkey/verify rejects a wrong-origin assertion with RpIdMismatch", async () => {
      const challenge = crypto.getRandomValues(new Uint8Array(32));
      const sig = await signWithSoftwarePasskey({ ...user, rpId: "paidmark-login.evil" }, challenge);
      const r = await api("POST", "/api/passkey/verify", {
        accountAddress: account,
        challengeHex32: bytesToHex(challenge),
        ...sigDataToJson(sig),
      });
      assert(r.status === 422 && /RpIdMismatch/.test(r.json.error), `got ${r.status} ${r.json.error}`);
      return "same key, other RP ID: RpIdMismatch";
    });

    await check("CAP-71 guardian recovery: POST /api/passkey/recover proposes a new passkey, which takes over the same C... address after the waiting time", async () => {
      const lost = await createSoftwarePasskey("paidmark.local");
      const d = await ok("POST", "/api/passkey/deploy", {
        credentialIdHex: bytesToHex(lost.credentialId),
        publicKeyHex65: bytesToHex(lost.publicKey),
        fundTestXlm: false,
        rpId: lost.rpId,
        enableGuardian: true,
        recoveryDelaySecs: RECOVERY_TRIAL_SECS,
      });
      assert(d.guardian === health.guardianPublicKey && d.guardianIsApiGuardian && /^[0-9a-f]{32}$/.test(d.recoveryCode ?? ""), "no API guardian or recovery code");
      assert(d.guardian !== health.sponsorPublicKey, "the guardian is the fee sponsor");
      const bad = await api("POST", "/api/passkey/recover", {
        accountId: d.accountAddress,
        newCredentialId: "aa",
        newPublicKey: bytesToHex(lost.publicKey).replace(/..$/, "00"),
        recoveryCode: "0".repeat(32),
      });
      assert(bad.status === 403 && bad.json.code === "InvalidRecoveryCode", `wrong code got ${bad.status}`);
      const next = await createSoftwarePasskey("paidmark.local");
      const r = await ok("POST", "/api/passkey/recover", {
        accountId: d.accountAddress,
        newCredentialId: bytesToHex(next.credentialId),
        newPublicKey: bytesToHex(next.publicKey),
        newRpId: next.rpId,
        recoveryCode: d.recoveryCode,
      });
      assert(r.accountId === d.accountAddress && r.tx.feeBumped && /^[0-9a-f]{64}$/.test(r.txHash), "the proposal was not fee bumped");
      const early = await api("POST", "/api/passkey/recover/finish", { accountId: d.accountAddress });
      assert(early.status === 409 && early.json.code === "RecoveryNotReady", `finishing at once answered ${early.status} ${early.json.code}`);
      await new Promise((go) => setTimeout(go, r.readyAt * 1000 + 8_000 - Date.now()));
      const done = await ok("POST", "/api/passkey/recover/finish", { accountId: d.accountAddress });
      const info = await ok("GET", `/api/passkey/${d.accountAddress}`);
      assert(info.credentialIdHex === bytesToHex(next.credentialId) && info.rotationCount === 1, "get_signer does not show the new key");
      const challenge = crypto.getRandomValues(new Uint8Array(32));
      const fresh = await api("POST", "/api/passkey/verify", { accountAddress: d.accountAddress, challengeHex32: bytesToHex(challenge), ...sigDataToJson(await signWithSoftwarePasskey(next, challenge)) });
      const old = await api("POST", "/api/passkey/verify", { accountAddress: d.accountAddress, challengeHex32: bytesToHex(challenge), ...sigDataToJson(await signWithSoftwarePasskey(lost, challenge)) });
      assert(fresh.status === 200 && fresh.json.verified === true, "replacement key does not verify");
      assert(old.status === 422, `lost key still verifies (${old.status})`);
      return `${d.accountAddress.slice(0, 8)}... taken over in ${done.txHash.slice(0, 10)}... after ${r.waitSecs} s, old key rejected`;
    });

    await check("POST /api/invoices/create rejects splits that do not sum to 10,000 bps", async () => {
      const r = await api("POST", "/api/invoices/create", {
        reference: "Bad split",
        currency: "EUR",
        amount: "5",
        pay: "XLM",
        milestones: [{ label: "All", bps: 10000 }],
        splits: [{ recipient: account, bps: 9000 }],
      });
      assert(r.status === 400, `got ${r.status}`);
    });

    let invoiceId;
    let muxed;
    await check("POST /api/invoices/create creates a live EUR invoice bound to the passkey", async () => {
      const r = await ok("POST", "/api/invoices/create", {
        reference: "Smoke Test Retainer",
        currency: "EUR",
        amount: "3",
        pay: "XLM",
        slippageBps: 150,
        expiryDays: 7,
        milestones: [
          { label: "Delivery", bps: 5000 },
          { label: "Sign-off", bps: 5000 },
        ],
        payer: account,
      });
      invoiceId = r.invoiceId;
      muxed = r.muxedAddress;
      assert(muxed.startsWith("W") && r.txHash, "bad create response");
      return `#${invoiceId} ${muxed.slice(0, 10)}...`;
    });

    const signAndSubmit = async (prepPath, prepBody, submitPath) => {
      const prep = await ok("POST", prepPath, prepBody);
      const sig = await signWithSoftwarePasskey(user, hexToBytes(prep.challengeHex32));
      return ok("POST", submitPath, { requestId: prep.requestId, ...sigDataToJson(sig) });
    };

    await check("Passkey pays the invoice W... address (prepare, sign, fee-bumped submit)", async () => {
      const r = await signAndSubmit(`/api/invoices/${invoiceId}/fund/prepare`, { payer: account }, `/api/invoices/${invoiceId}/fund/submit`);
      assert(r.tx.feeBumped && r.tx.checkAuthCpuInstructions > 0, "no passkey __check_auth");
      assert(r.result.status === "Funded", r.result.status);
      return `tx ${r.txHash.slice(0, 10)}..., __check_auth ~${r.tx.checkAuthCpuInstructions} CPU`;
    });

    await check("Passkey releases milestone 0 with a gasless FeeBumpTransaction", async () => {
      const r = await signAndSubmit(
        `/api/invoices/${invoiceId}/release/prepare`,
        { milestoneIndex: 0 },
        `/api/invoices/${invoiceId}/release/submit`,
      );
      assert(r.tx.feeBumped && r.tx.feeSource === health.sponsorPublicKey, "fee source is not the sponsor");
      return `tx ${r.txHash.slice(0, 10)}..., payout ${r.result.payout_amount} stroops`;
    });

    await check("Released milestone cannot be released twice", async () => {
      const r = await api("POST", `/api/invoices/${invoiceId}/release/prepare`, { milestoneIndex: 0 });
      assert(r.status === 409, `got ${r.status}`);
    });

    await check("Passkey releases milestone 1 and completes the invoice with 0 dust", async () => {
      await signAndSubmit(`/api/invoices/${invoiceId}/release/prepare`, { milestoneIndex: 1 }, `/api/invoices/${invoiceId}/release/submit`);
      const d = await ok("GET", `/api/invoices/${invoiceId}`);
      assert(d.invoice.status === "Completed", d.invoice.status);
      const total = d.receipts.flatMap((r) => r.payouts).reduce((a, p) => a + BigInt(p.amount), 0n);
      assert(total === BigInt(d.invoice.funded_amount), "dust detected");
      return `${d.receipts.length} receipts, ${total} stroops paid out`;
    });

    await check("Refund guard: refund_expired before expiry is rejected in simulation", async () => {
      const r = await ok("POST", `/api/invoices/${invoiceId}/refund`, { execute: false });
      assert(r.simulated.ok === false, "refund simulation unexpectedly succeeded");
      return r.simulated.result;
    });

    await check("Passkey seller identity: the passkey account signs create_invoice and cancel_invoice as creator (fee-bumped, 0 XLM)", async () => {
      const prep = await ok("POST", "/api/invoices/prepare-create", {
        reference: "Smoke Passkey Seller",
        currency: "EUR",
        amount: "2",
        pay: "XLM",
        milestones: [{ label: "All", bps: 10000 }],
        creatorAccount: account,
      });
      assert(Buffer.from(prep.challengeBase64Url, "base64url").toString("hex") === prep.challengeHex32 && prep.prepareId === prep.requestId, "bad seller challenge");
      const sign = async (p) => sigDataToJson(await signWithSoftwarePasskey(user, hexToBytes(p.challengeHex32)));
      const created = await ok("POST", "/api/invoices/submit-create", { prepareId: prep.prepareId, ...(await sign(prep)) });
      assert(created.creator === account && created.tx.feeBumped && created.tx.userFeeStroops === 0 && created.tx.checkAuthCpuInstructions > 0, "create_invoice not signed by the passkey or not fee bumped");
      assert(!("cancelCode" in created), "a passkey-issued invoice must not get a relayer cancelCode");
      const d = await ok("GET", `/api/invoices/${created.invoiceId}`);
      assert(d.invoice.creator === account, `on-chain creator is ${d.invoice.creator}`);
      const relayer = await api("POST", `/api/invoices/${created.invoiceId}/cancel`, { cancelCode: "0".repeat(32) });
      assert(relayer.status === 403, `relayer cancel answered ${relayer.status}`);
      const prepCancel = await ok("POST", `/api/invoices/${created.invoiceId}/prepare-cancel`);
      const cancelled = await ok("POST", `/api/invoices/${created.invoiceId}/submit-cancel`, { prepareId: prepCancel.prepareId, ...(await sign(prepCancel)) });
      assert(cancelled.status === "Refunded" && cancelled.authorizedBy === "creator-passkey" && cancelled.tx.feeBumped, "cancel_invoice not creator-signed");
      const closed = await api("POST", `/api/invoices/${created.invoiceId}/prepare-cancel`);
      assert(closed.status === 409 && closed.json.code === "InvalidInvoiceState", `second cancel answered ${closed.status}`);
      return `#${created.invoiceId} creator ${account.slice(0, 6)}..., create ${created.txHash.slice(0, 10)}..., cancel ${cancelled.txHash.slice(0, 10)}...`;
    });

    await check("Demo payer passkey account holds >= 500 XLM (live sponsor top-up, Friendbot merge if the sponsor is low)", async () => {
      const env = localEnv();
      const holder = env.PAIDMARK_DEMO_PAYER_ACCOUNT || state.deployment.accounts.demoPayerPasskeyAccount;
      assert(/^C[A-Z2-7]{55}$/.test(holder ?? ""), "no demo payer passkey account");
      const chain = new PaidmarkStellar({ rpcUrl: state.deployment.rpcUrl ?? TESTNET.rpcUrl });
      if (!env.PAIDMARK_SPONSOR_SECRET) {
        const bal = await chain.tokenBalance(TESTNET.nativeSac, holder);
        return `${holder.slice(0, 4)}...${holder.slice(-4)} holds ${(Number(bal) / 1e7).toFixed(2)} XLM; no local sponsor secret, fund-demo tops up on demand`;
      }
      const r = await ensureXlmBalance({
        chain,
        sponsor: Keypair.fromSecret(env.PAIDMARK_SPONSOR_SECRET),
        holder,
        min: DEMO_PAYER_MIN,
        target: DEMO_PAYER_TARGET,
      });
      const after = await chain.tokenBalance(TESTNET.nativeSac, holder);
      assert(after >= DEMO_PAYER_MIN, `demo payer holds ${after} stroops after top-up`);
      const xlm = (v) => (Number(v) / 1e7).toFixed(2);
      const how = r.topUpTxHash ? `topped up from ${xlm(r.balanceBeforeStroops)} XLM, tx ${r.topUpTxHash.slice(0, 10)}...` : "no top-up needed";
      const refill = r.sponsorRefill ? `, sponsor refilled by Friendbot merge ${r.sponsorRefill.hash.slice(0, 10)}...` : "";
      return `${holder.slice(0, 4)}...${holder.slice(-4)} holds ${xlm(after)} XLM (${how}${refill})`;
    });

    await check("Demo payer funds a fresh invoice gaslessly via fund-demo", async () => {
      const c = await ok("POST", "/api/invoices/create", {
        reference: "Smoke Demo Payer",
        currency: "USD",
        amount: "2",
        pay: "XLM",
        milestones: [{ label: "All", bps: 10000 }],
      });
      const f = await ok("POST", `/api/invoices/${c.invoiceId}/fund-demo`);
      assert(f.tx.feeBumped && f.muxedAddress === c.muxedAddress, "bad fund-demo");
      const rel = await ok("POST", `/api/invoices/${c.invoiceId}/release`, { milestoneIndex: 0, mode: "demo" });
      assert(rel.tx.feeBumped, "release not fee bumped");
      return `#${c.invoiceId} funded ${f.fundedStroops} stroops and released`;
    });

    const SKIP_ARBITER = "requires deployed arbiter key in .env; run pnpm deploy:testnet for a local arbiter";
    if (!arbiterManaged) {
      await check("Zero-secret mode: reconcile answers 409 ArbiterNotManaged, and the draft cancels only with its cancelCode", async () => {
        const c = await ok("POST", "/api/invoices/create", {
          reference: "Smoke Arbiter Guard",
          currency: "EUR",
          amount: "2",
          pay: "XLM",
          milestones: [{ label: "All", bps: 10000 }],
        });
        assert(/^[0-9a-f]{32}$/.test(c.cancelCode ?? ""), "create did not return a cancelCode");
        const r = await api("POST", `/api/invoices/${c.invoiceId}/reconcile`, { payer: health.externalWalletAccount });
        assert(r.status === 409 && r.json.code === "ArbiterNotManaged", `expected 409 ArbiterNotManaged, got ${r.status} ${r.json?.code}`);
        const noCode = await api("POST", `/api/invoices/${c.invoiceId}/cancel`, {});
        assert(noCode.status === 403 && noCode.json.code === "InvalidCancelCode", `cancel without code: ${noCode.status} ${noCode.json?.code}`);
        const cancelled = await ok("POST", `/api/invoices/${c.invoiceId}/cancel`, { cancelCode: c.cancelCode });
        assert(cancelled.status === "Refunded", `cancel returned ${cancelled.status}`);
        return `draft #${c.invoiceId}: reconcile 409 ArbiterNotManaged, cancel 403 without code, Refunded with it`;
      });
      skip("An underpaid direct W... transfer is refunded to its sender by the arbiter (single-use tx_ref)", SKIP_ARBITER);
    } else {
      await check("An underpaid direct W... transfer is refunded to its sender by the arbiter (single-use tx_ref)", async () => {
        const chain = new PaidmarkStellar({ rpcUrl: state.deployment.rpcUrl ?? TESTNET.rpcUrl });
        const sender = Keypair.random();
        const fb = await fetch(`${TESTNET.friendbotUrl}?addr=${sender.publicKey()}`);
        assert(fb.ok, `friendbot answered ${fb.status}`);
        const c = await ok("POST", "/api/invoices/create", {
          reference: "Smoke Underpaid Transfer",
          currency: "EUR",
          amount: "2",
          pay: "XLM",
          milestones: [{ label: "All", bps: 10000 }],
          payer: sender.publicKey(),
        });
        const d = await ok("GET", `/api/invoices/${c.invoiceId}`);
        const half = BigInt(d.liveQuote.pay_amount_stroops) / 2n;
        const t = await chain.transfer(TESTNET.nativeSac, sender, c.muxedAddress, half);
        const early = await api("POST", `/api/invoices/${c.invoiceId}/reconcile`, {});
        assert(early.status !== 200, "an underpaid deposit was reconciled");
        const before = await chain.tokenBalance(TESTNET.nativeSac, sender.publicKey());
        const r = await ok("POST", `/api/invoices/${c.invoiceId}/refund-unallocated`, { payer: sender.publicKey() });
        assert(r.refundedStroops === half.toString() && r.txRef === t.hash && r.refKind === "transfer" && r.tx.feeBumped, `unexpected refund ${JSON.stringify(r)}`);
        const after = await chain.tokenBalance(TESTNET.nativeSac, sender.publicKey());
        assert(after - before === half, `sender received ${after - before}, expected ${half}`);
        const again = await api("POST", `/api/invoices/${c.invoiceId}/refund-unallocated`, { payer: sender.publicKey() });
        assert(again.status === 409, `second refund answered ${again.status}`);
        const inv = await ok("GET", `/api/invoices/${c.invoiceId}`);
        assert(inv.invoice.status === "Draft" && inv.invoice.funded_amount === "0", "the invoice state changed");
        return `#${c.invoiceId}: sent ${half} stroops, reconcile ${early.status} ${early.json?.code}, refunded ${r.txHash.slice(0, 10)}..., replay ${again.json.code}`;
      });
    }
    let extInvoice;
    await check("External wallet pays its deposit address with a plain memo-less transfer, locked by fund_from_box (no arbiter)", async () => {
      const c = await ok("POST", "/api/invoices/create", {
        reference: "Smoke External Wallet",
        currency: "EUR",
        amount: "2",
        pay: "XLM",
        milestones: [
          { label: "Draft", bps: 3000 },
          { label: "Final", bps: 7000 },
        ],
      });
      const d = await ok("GET", `/api/invoices/${c.invoiceId}`);
      const payer = health.externalWalletAccount;
      const box = await ok("GET", `/api/invoices/${c.invoiceId}/deposit-box?payer=${payer}`);
      const local = await deriveDepositBoxAddress({
        escrowContractId: state.deployment.contracts.escrow.contractId,
        invoiceId: c.invoiceId,
        payer,
        networkPassphrase: TESTNET.networkPassphrase,
      });
      assert(box.address === local && box.balanceStroops === "0" && !box.fundable, `unexpected box ${JSON.stringify(box)}`);
      const uri = buildSep0007PayUri({
        destination: box.address,
        amount: stroopsToSep7Amount(d.liveQuote.pay_amount_stroops),
        networkPassphrase: TESTNET.networkPassphrase,
      });
      assert(parseSep0007PayUri(uri).destination === box.address && !/memo/.test(uri), "bad SEP-0007 URI");
      const r = await ok("POST", `/api/invoices/${c.invoiceId}/fund-from-box`, { mode: "demo-wallet" });
      assert(r.transfer && r.transfer.memo === null, "no memo-less transfer");
      assert(r.fundingMethod === "DepositBox" && r.tx.feeBumped, "fund_from_box not fee bumped or wrong method");
      assert(r.payer === payer && r.depositBox === local, "wrong payer or box");
      const after = await ok("GET", `/api/invoices/${c.invoiceId}`);
      assert(after.invoice.status === "Funded" && after.invoice.funded_amount === r.fundedStroops, after.invoice.status);
      extInvoice = c.invoiceId;
      return `#${c.invoiceId} transfer ${r.transfer.txHash.slice(0, 10)}..., fund_from_box ${r.txHash.slice(0, 10)}..., ${r.fundedStroops} stroops`;
    });

    await check("Contractor review window: milestone review state is exposed and an undelivered claim is rejected (0 XLM)", async () => {
      assert(extInvoice, "no external wallet invoice");
      const d = await ok("GET", `/api/invoices/${extInvoice}`);
      assert(Array.isArray(d.milestoneReview) && d.milestoneReview.length === d.invoice.milestones.length, "milestoneReview missing");
      assert(d.milestoneReview.every((m) => m.delivered_at === "0" && !m.disputed), "unexpected review state");
      const r = await api("POST", `/api/invoices/${extInvoice}/milestones/0/claim`);
      assert(r.status === 422 && r.json.code === "MilestoneNotDelivered", `expected 422 MilestoneNotDelivered, got ${r.status} ${r.json?.code}`);
      return `${d.milestoneReview.length} milestones, claim before delivery rejected with MilestoneNotDelivered (#31)`;
    });

    await check("External wallet payer releases both milestones (0 dust) and the tax summary invariant holds", async () => {
      assert(extInvoice, "no external wallet invoice");
      await ok("POST", `/api/invoices/${extInvoice}/release`, { milestoneIndex: 1, mode: "demo" });
      await ok("POST", `/api/invoices/${extInvoice}/release`, { milestoneIndex: 0, mode: "demo" });
      const d = await ok("GET", `/api/invoices/${extInvoice}`);
      assert(d.invoice.status === "Completed", d.invoice.status);
      const roles = { taxVaults: [state.deployment.accounts.taxVault], studioOps: [state.deployment.accounts.studioOps] };
      const s = taxSplitSummary([{ invoice: d.invoice, receipts: d.receipts }], roles);
      assert(s.invariantHolds && s.strandedStroops === 0n, `stranded ${s.strandedStroops}`);
      const a = s.assets[0];
      return `routed ${a.routed.contractor}/${a.routed.tax}/${a.routed.studio} stroops (contractor/tax/studio), 0 stranded`;
    });
  }

  await check("Web app is served from apps/web/dist", async () => {
    const res = await fetch(base + "/");
    const html = await res.text();
    assert(res.ok && html.includes('<div id="root">'), "index.html not served");
    assert(res.headers.get("content-security-policy")?.includes("default-src 'self'"), "missing CSP");
    const { entry, count } = await pageScripts(base, html);
    return `${entry} and ${count - 1} more`;
  });

  console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ""}`);
  return failed;
}

main()
  .then((failures) => {
    child?.kill();
    process.exit(failures ? 1 : 0);
  })
  .catch((e) => {
    console.error(e);
    child?.kill();
    process.exit(1);
  });
