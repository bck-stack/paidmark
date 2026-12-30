/**
 * Offline refund exit: a single self-contained HTML file that lets a payer
 * reclaim unreleased escrow without the Paidmark API or web app.
 *
 * The page inlines its own StrKey codec (base32 + CRC16-XModem) to derive the
 * CAP-84 `W...` deposit address of any invoice, generates copy-paste
 * `stellar contract invoke` commands for `get_invoice`, `get_receipts` and the
 * permissionless `refund_expired`, and reads pasted `get_invoice` output to
 * say whether a refund is available yet. A `default-src 'none'` CSP with
 * hashed inline script and style blocks every network request.
 *
 * Browser safe (no Node or Stellar SDK imports).
 */
import type { Deployment } from "./deployment.js";

export interface RecoveryInvoice {
  invoiceId: number;
  reference: string;
  muxedAddress: string;
  expectedStatus?: string;
}

export interface RecoveryConfig {
  escrowContractId: string;
  networkPassphrase: string;
  rpcUrl: string;
  /** Network name shown in the page, for example `testnet`. */
  network: string;
  /** Known invoices with their `W...` addresses derived by `@stellar/stellar-sdk`. */
  invoices: RecoveryInvoice[];
  /** ISO timestamp shown in the footer. Use the deploy time so builds are reproducible. */
  generatedAt: string;
  defaultInvoiceId?: number;
}

export const RECOVERY_FILE = "recovery/paidmark-refund-exit.html";

/**
 * Page config from `deployments/<network>.json`. Uses the deploy time as the
 * footer timestamp, so rebuilding from the same deployment is byte-identical.
 * Defaults to the newest invoice expected to be `Funded` (the realistic
 * refund case).
 */
export function recoveryConfigFromDeployment(d: Deployment): RecoveryConfig {
  const funded = d.invoices.filter((i) => i.expectedStatus === "Funded");
  return {
    escrowContractId: d.contracts.escrow.contractId,
    networkPassphrase: d.networkPassphrase,
    rpcUrl: d.rpcUrl,
    network: d.network,
    invoices: d.invoices.map((i) => ({ invoiceId: i.invoiceId, reference: i.reference, muxedAddress: i.muxedAddress, expectedStatus: i.expectedStatus })),
    generatedAt: d.deployedAt,
    defaultInvoiceId: funded.at(-1)?.invoiceId ?? d.invoices[0]?.invoiceId,
  };
}

/**
 * Inline script of the recovery page. Plain ES2020 with `var` and function
 * declarations, so tests can run it in a `vm` context without a DOM and call
 * `paidmarkMuxedAddress`, `recoveryCommands` and `analyzeInvoice` directly.
 */
export const RECOVERY_SCRIPT = String.raw`"use strict";
var ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
var VERSION_ACCOUNT = 48;
var VERSION_SEED = 144;
var VERSION_CONTRACT = 16;
var VERSION_MUXED_CONTRACT = 176;
var U64_MAX = (1n << 64n) - 1n;
var ERRORS = { 8: "Unauthorized", 11: "InvoiceNotFound", 14: "InvalidInvoiceState", 21: "InvoiceNotExpired", 22: "AmountTooLow", 29: "MilestonePendingReview", 30: "MilestoneDisputed", 43: "AwardPending" };

function crc16Xmodem(bytes) {
  var crc = 0;
  for (var i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 8;
    for (var b = 0; b < 8; b++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

function base32Encode(bytes) {
  var out = "";
  var buffer = 0;
  var bits = 0;
  for (var i = 0; i < bytes.length; i++) {
    buffer = ((buffer << 8) | bytes[i]) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

function base32Decode(s) {
  var out = [];
  var buffer = 0;
  var bits = 0;
  for (var i = 0; i < s.length; i++) {
    var v = ALPHABET.indexOf(s[i]);
    if (v < 0) throw new Error("invalid character in address");
    buffer = ((buffer << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function encodeCheck(version, payload) {
  var body = new Uint8Array(payload.length + 1);
  body[0] = version;
  body.set(payload, 1);
  var crc = crc16Xmodem(body);
  var full = new Uint8Array(body.length + 2);
  full.set(body);
  full[body.length] = crc & 0xff;
  full[body.length + 1] = crc >> 8;
  return base32Encode(full);
}

function decodeCheck(version, s, len) {
  var raw = base32Decode(s);
  if (raw.length !== len + 3) throw new Error("address has the wrong length");
  if (raw[0] !== version) throw new Error("address has the wrong type prefix");
  var body = raw.subarray(0, raw.length - 2);
  var crc = crc16Xmodem(body);
  if (raw[raw.length - 2] !== (crc & 0xff) || raw[raw.length - 1] !== crc >> 8) throw new Error("address checksum (CRC16-XModem) does not match");
  var payload = body.slice(1);
  if (encodeCheck(version, payload) !== s) throw new Error("address is not canonical");
  return payload;
}

function isStrKey(version, s, len) {
  try {
    decodeCheck(version, s, len);
    return true;
  } catch (e) {
    return false;
  }
}

function parseInvoiceId(v) {
  var s = String(v).trim();
  if (!/^\d{1,20}$/.test(s)) throw new Error("invoice id must be a whole number");
  var id = BigInt(s);
  if (id > U64_MAX) throw new Error("invoice id does not fit in a u64");
  return id;
}

function checkContractId(contractId) {
  var c = String(contractId).trim();
  if (c.charAt(0) !== "C") throw new Error("escrow contract id must start with C");
  decodeCheck(VERSION_CONTRACT, c, 32);
  return c;
}

/** CAP-84 muxed contract address: version 22 << 3, 32-byte contract id, 8-byte big-endian invoice id. */
function paidmarkMuxedAddress(contractId, invoiceId) {
  var contract = decodeCheck(VERSION_CONTRACT, checkContractId(contractId), 32);
  var id = parseInvoiceId(invoiceId);
  var payload = new Uint8Array(40);
  payload.set(contract, 0);
  for (var i = 7; i >= 0; i--) {
    payload[32 + i] = Number(id & 0xffn);
    id >>= 8n;
  }
  return encodeCheck(VERSION_MUXED_CONTRACT, payload);
}

function decodePaidmarkMuxedAddress(w) {
  var payload = decodeCheck(VERSION_MUXED_CONTRACT, String(w).trim(), 40);
  var id = 0n;
  for (var i = 32; i < 40; i++) id = (id << 8n) | BigInt(payload[i]);
  return { contractId: encodeCheck(VERSION_CONTRACT, payload.slice(0, 32)), invoiceId: id.toString() };
}

/** CLI identity name or G... public key. Secret keys are refused so they never get pasted here. */
function checkSource(source) {
  var s = String(source).trim();
  if (/^S[A-Z2-7]{55}$/.test(s) && isStrKey(VERSION_SEED, s, 32)) throw new Error("never paste a secret key here; use a stellar CLI identity name");
  if (/^G[A-Z2-7]{55}$/.test(s)) {
    if (!isStrKey(VERSION_ACCOUNT, s, 32)) throw new Error("G... account checksum does not match");
    return s;
  }
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(s)) throw new Error("source must be a stellar CLI identity name (letters, digits, - and _) or a G... account");
  return s;
}

function recoveryCommands(cfg, contractId, invoiceId, source) {
  var c = checkContractId(contractId);
  var id = parseInvoiceId(invoiceId).toString();
  var src = checkSource(source);
  var net = " --rpc-url " + cfg.rpcUrl + ' --network-passphrase "' + cfg.networkPassphrase + '"';
  var base = "stellar contract invoke --id " + c + " --source-account " + src + net;
  return {
    setup: src.charAt(0) === "G" && src.length === 56 ? null : "stellar keys generate " + src + " --fund" + net,
    inspect: base + " --send=no -- get_invoice --invoice_id " + id,
    receipts: base + " --send=no -- get_receipts --invoice_id " + id,
    dryRun: base + " --send=no -- refund_expired --invoice_id " + id,
    refund: base + " --send=yes -- refund_expired --invoice_id " + id,
  };
}

function formatE7(v) {
  var n = BigInt(v);
  var neg = n < 0n;
  if (neg) n = -n;
  var frac = (n % 10000000n).toString();
  while (frac.length < 7) frac = "0" + frac;
  return (neg ? "-" : "") + (n / 10000000n).toString() + "." + frac;
}

/** Reads pasted get_invoice JSON and says what refund_expired would do right now. */
function analyzeInvoice(input, nowSecs) {
  var inv = typeof input === "string" ? JSON.parse(input) : input;
  if (!inv || typeof inv !== "object" || inv.status === undefined || inv.expiry_ts === undefined) {
    throw new Error("this is not get_invoice output (status and expiry_ts are missing)");
  }
  var status = String(inv.status);
  var funded = BigInt(String(inv.funded_amount || 0));
  var released = BigInt(String(inv.released_amount || 0));
  var refunded = BigInt(String(inv.refunded_amount || 0));
  var expiry = Number(inv.expiry_ts);
  var now = nowSecs === undefined ? Math.floor(Date.now() / 1000) : nowSecs;
  var expired = now > expiry;
  var open = status === "Draft" || status === "Funded" || status === "PartiallyReleased";
  var refundable = open ? funded - released - refunded : 0n;
  var asset = String(inv.pay_symbol || "");
  var payer = inv.payer ? String(inv.payer) : null;
  var expiryIso = new Date(expiry * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  var message;
  if (status === "Completed") message = "Nothing to reclaim: every milestone was released and paid out to the split recipients.";
  else if (status === "Refunded") message = "Already refunded: " + formatE7(refunded) + " " + asset + " went back to the payer.";
  else if (!expired) message = "refund_expired unlocks after " + expiryIso + " (in " + Math.ceil((expiry - now) / 86400) + " day(s)). Until then it fails with InvoiceNotExpired (#21).";
  else if (refundable > 0n) message = "refund_expired is available now: it returns " + formatE7(refundable) + " " + asset + " to the bound payer " + payer + ". Anyone can submit it. While delivered work is in review it still fails with MilestonePendingReview (#29), in a dispute with MilestoneDisputed (#30).";
  else message = "Expired with nothing escrowed. refund_expired would only close the invoice (0 " + asset + ").";
  return {
    id: String(inv.id),
    status: status,
    payer: payer,
    asset: asset,
    fundedStroops: funded.toString(),
    releasedStroops: released.toString(),
    refundableStroops: refundable.toString(),
    expiryIso: expiryIso,
    expired: expired,
    canRefundNow: open && expired,
    message: message,
  };
}

function describeCliError(text) {
  var m = /Error\(Contract, #(\d+)\)/.exec(String(text));
  if (!m) return null;
  var code = Number(m[1]);
  return (ERRORS[code] || "PaidmarkError") + " (#" + code + ")";
}

function selfCheck(cfg) {
  var results = [];
  for (var i = 0; i < cfg.invoices.length; i++) {
    var inv = cfg.invoices[i];
    var derived = paidmarkMuxedAddress(cfg.escrowContractId, inv.invoiceId);
    results.push({ invoiceId: inv.invoiceId, ok: derived === inv.muxedAddress, derived: derived });
  }
  return results;
}

if (typeof document !== "undefined") {
  (function () {
    var cfg = JSON.parse(document.getElementById("paidmark-config").textContent);
    var $ = function (id) { return document.getElementById(id); };
    var known = {};
    for (var i = 0; i < cfg.invoices.length; i++) known[String(cfg.invoices[i].invoiceId)] = cfg.invoices[i];

    function setText(id, text) { $(id).textContent = text; }
    function setError(id, err) {
      var el = $(id);
      el.textContent = err ? String(err.message || err) : "";
      el.hidden = !err;
    }

    function render() {
      var contractId = $("contract").value.trim();
      var idText = $("invoice").value.trim();
      var source = $("source").value.trim();
      setError("address-error", null);
      setError("command-error", null);
      try {
        var w = paidmarkMuxedAddress(contractId, idText);
        setText("w-address", w);
        var back = decodePaidmarkMuxedAddress(w);
        var hit = known[back.invoiceId];
        var note = "Decodes back to contract " + back.contractId.slice(0, 8) + "... and invoice #" + back.invoiceId + ".";
        if (hit && contractId === cfg.escrowContractId) {
          note += hit.muxedAddress === w ? " Matches the address recorded at deploy time for \"" + hit.reference + "\"." : " DOES NOT match the recorded address.";
        }
        setText("w-note", note);
      } catch (e) {
        setText("w-address", "");
        setText("w-note", "");
        setError("address-error", e);
      }
      try {
        var c = recoveryCommands(cfg, contractId, idText, source);
        $("cmd-setup-row").hidden = c.setup === null;
        setText("cmd-setup", c.setup || "");
        setText("cmd-inspect", c.inspect);
        setText("cmd-receipts", c.receipts);
        setText("cmd-dryrun", c.dryRun);
        setText("cmd-refund", c.refund);
      } catch (e) {
        ["cmd-setup", "cmd-inspect", "cmd-receipts", "cmd-dryrun", "cmd-refund"].forEach(function (id) { setText(id, ""); });
        setError("command-error", e);
      }
    }

    function analyze() {
      var text = $("paste").value.trim();
      setError("analysis-error", null);
      $("analysis").hidden = true;
      if (!text) return;
      var cliErr = describeCliError(text);
      if (cliErr && text.charAt(0) !== "{") {
        setText("analysis-message", "The CLI reported " + cliErr + ".");
        setText("analysis-detail", "");
        $("analysis").hidden = false;
        return;
      }
      try {
        var a = analyzeInvoice(text);
        setText("analysis-message", a.message);
        setText("analysis-detail", "Invoice #" + a.id + ": " + a.status + ", funded " + formatE7(a.fundedStroops) + " " + a.asset + ", released " + formatE7(a.releasedStroops) + " " + a.asset + ", refundable " + formatE7(a.refundableStroops) + " " + a.asset + ", expiry " + a.expiryIso + ".");
        $("analysis").className = a.canRefundNow ? "result ok" : "result";
        $("analysis").hidden = false;
      } catch (e) {
        setError("analysis-error", e);
      }
    }

    var select = $("known");
    for (var j = 0; j < cfg.invoices.length; j++) {
      var opt = document.createElement("option");
      opt.value = String(cfg.invoices[j].invoiceId);
      opt.textContent = "#" + cfg.invoices[j].invoiceId + " " + cfg.invoices[j].reference;
      select.appendChild(opt);
    }
    var custom = document.createElement("option");
    custom.value = "";
    custom.textContent = "Other invoice id";
    select.appendChild(custom);

    $("contract").value = cfg.escrowContractId;
    $("invoice").value = String(cfg.defaultInvoiceId || (cfg.invoices[0] && cfg.invoices[0].invoiceId) || 1001);
    select.value = known[$("invoice").value] ? $("invoice").value : "";

    select.addEventListener("change", function () {
      if (select.value) $("invoice").value = select.value;
      render();
    });
    $("invoice").addEventListener("input", function () {
      select.value = known[$("invoice").value.trim()] ? $("invoice").value.trim() : "";
      render();
    });
    $("contract").addEventListener("input", render);
    $("source").addEventListener("input", render);
    $("paste").addEventListener("input", analyze);

    Array.prototype.forEach.call(document.querySelectorAll("button[data-copy]"), function (btn) {
      btn.addEventListener("click", function () {
        var text = $(btn.getAttribute("data-copy")).textContent;
        var done = function () {
          btn.textContent = "Copied";
          setTimeout(function () { btn.textContent = "Copy"; }, 1200);
        };
        if (navigator.clipboard && window.isSecureContext) {
          navigator.clipboard.writeText(text).then(done, function () { btn.textContent = "Select it and copy"; });
        } else {
          var ta = document.createElement("textarea");
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          document.body.removeChild(ta);
          done();
        }
      });
    });

    var checks = selfCheck(cfg);
    var passed = checks.filter(function (r) { return r.ok; }).length;
    setText("self-check", passed + "/" + checks.length + " recorded W... addresses re-derived offline by this page's own CRC16-XModem encoder");
    $("self-check").className = passed === checks.length ? "pill ok" : "pill bad";
    render();
  })();
}
`;

export const RECOVERY_STYLE = `
:root { --ink: #111827; --soft: #4b5563; --faint: #6b7280; --line: #e5e7eb; --paper: #f9fafb; --forest: #047857; --forest-wash: #ecfdf5; --cobalt: #1d4ed8; --brick: #b91c1c; --ochre: #b45309; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; }
header { background: #fff; border-bottom: 1px solid var(--line); }
.wrap { max-width: 880px; margin: 0 auto; padding: 0 20px; }
header .wrap { display: flex; align-items: center; justify-content: space-between; gap: 12px; height: 56px; }
.brand { font-weight: 700; font-size: 17px; letter-spacing: -0.01em; }
main { padding: 28px 0 48px; }
h1 { font-size: 26px; line-height: 1.2; margin: 0 0 8px; letter-spacing: -0.02em; }
h2 { font-size: 15px; margin: 0 0 4px; }
p { margin: 0 0 10px; color: var(--soft); }
section { background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: 18px 20px; margin-top: 18px; }
label { display: block; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--faint); margin: 12px 0 4px; }
input, select, textarea { width: 100%; font: 13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: #fff; color: var(--ink); }
textarea { min-height: 96px; resize: vertical; }
.row { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); gap: 12px; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: anywhere; }
.address { font-size: 15px; font-weight: 600; padding: 10px 12px; border-radius: 8px; background: var(--forest-wash); border: 1px solid #a7f3d0; color: var(--forest); margin: 6px 0; }
.cmd { display: flex; gap: 8px; align-items: flex-start; margin: 6px 0 12px; }
.cmd pre { flex: 1; min-width: 0; margin: 0; padding: 10px 12px; background: var(--ink); color: #f9fafb; border-radius: 8px; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
button { font: 600 12px ui-sans-serif, system-ui, sans-serif; padding: 8px 12px; border-radius: 8px; border: 1px solid var(--line); background: #fff; color: var(--ink); cursor: pointer; }
button:hover { background: var(--paper); }
.pill { display: inline-block; font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 999px; border: 1px solid var(--line); background: var(--paper); color: var(--soft); }
.pill.ok { background: var(--forest-wash); border-color: #a7f3d0; color: var(--forest); }
.pill.bad { background: #fef2f2; border-color: #fecaca; color: var(--brick); }
.error { color: var(--brick); font-size: 13px; margin: 6px 0 0; }
.result { margin-top: 10px; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--line); background: var(--paper); }
.result.ok { background: var(--forest-wash); border-color: #a7f3d0; }
.result p { margin: 0; color: var(--ink); }
.result p + p { margin-top: 4px; color: var(--soft); font-size: 13px; }
ol { margin: 6px 0 0; padding-left: 20px; color: var(--soft); }
footer { color: var(--faint); font-size: 12px; text-align: center; padding: 0 0 32px; }
@media (max-width: 640px) { .row { grid-template-columns: 1fr; } }
`;

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** JSON safe to embed in a `<script type="application/json">` block. */
function embedJson(v: unknown): string {
  return JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

async function sha256Base64(text: string): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  let bin = "";
  for (const b of digest) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Content-Security-Policy of the page: no network access at all, only the hashed inline script and style run. */
export async function recoveryCsp(): Promise<string> {
  return [
    "default-src 'none'",
    `script-src 'sha256-${await sha256Base64(RECOVERY_SCRIPT)}'`,
    `style-src 'sha256-${await sha256Base64(RECOVERY_STYLE)}'`,
    "img-src data:",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

export async function renderRecoveryHtml(cfg: RecoveryConfig): Promise<string> {
  const csp = await recoveryCsp();
  const config = {
    escrowContractId: cfg.escrowContractId,
    networkPassphrase: cfg.networkPassphrase,
    rpcUrl: cfg.rpcUrl,
    network: cfg.network,
    invoices: cfg.invoices.map((i) => ({ invoiceId: i.invoiceId, reference: i.reference, muxedAddress: i.muxedAddress })),
    defaultInvoiceId: cfg.defaultInvoiceId ?? null,
  };
  const net = escapeHtml(cfg.network);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Paidmark Offline Refund Exit</title>
<link rel="icon" href="data:,">
<style>${RECOVERY_STYLE}</style>
</head>
<body>
<header><div class="wrap"><span class="brand">Paidmark</span><span class="pill">Stellar ${net}, offline tool</span></div></header>
<main class="wrap">
<h1>Offline Refund Exit</h1>
<p>This single file works from disk (<span class="mono">file://</span>) with no Paidmark server, no API and no network access. Its Content-Security-Policy blocks every request, so nothing you type leaves this page. It derives your invoice deposit address offline and gives you the exact <span class="mono">stellar</span> CLI commands to inspect an invoice and reclaim all unreleased escrow after expiry.</p>
<p><span id="self-check" class="pill" data-testid="self-check">Running self-check...</span></p>

<section>
<h2>1. Find your invoice</h2>
<label for="contract">paidmark-escrow contract id</label>
<input id="contract" spellcheck="false" autocomplete="off" data-testid="contract">
<div class="row">
<div><label for="known">Deployed invoices</label><select id="known" data-testid="known"></select></div>
<div><label for="invoice">Invoice id</label><input id="invoice" inputmode="numeric" spellcheck="false" autocomplete="off" data-testid="invoice"></div>
</div>
<label>CAP-84 deposit address (derived offline)</label>
<div id="w-address" class="mono address" data-testid="w-address"></div>
<p id="w-note" class="mono" data-testid="w-note"></p>
<p id="address-error" class="error" hidden></p>
</section>

<section>
<h2>2. Run these commands with the stellar CLI</h2>
<p>Any funded Testnet key can submit them. <span class="mono">refund_expired</span> is permissionless: it always pays the invoice's bound payer, never the caller.</p>
<p>If the payer is a passkey account and its device is lost, its owner takes the money out of the account with the recovery file, from a copy of the source code: <span class="mono">pnpm paidmark rescue &lt;file&gt; --to &lt;address&gt;</span>.</p>
<label for="source">Your stellar CLI identity (or G... account for read-only commands)</label>
<input id="source" value="rescuer" spellcheck="false" autocomplete="off" data-testid="source">
<p id="command-error" class="error" hidden></p>
<div id="cmd-setup-row"><label>One-time: create and fund the identity (Testnet Friendbot)</label>
<div class="cmd"><pre id="cmd-setup" data-testid="cmd-setup"></pre><button type="button" data-copy="cmd-setup">Copy</button></div></div>
<label>Inspect the invoice (read only, simulated)</label>
<div class="cmd"><pre id="cmd-inspect" data-testid="cmd-inspect"></pre><button type="button" data-copy="cmd-inspect">Copy</button></div>
<label>Milestone receipts (read only)</label>
<div class="cmd"><pre id="cmd-receipts" data-testid="cmd-receipts"></pre><button type="button" data-copy="cmd-receipts">Copy</button></div>
<label>Dry run the refund (fails with InvoiceNotExpired #21 before expiry)</label>
<div class="cmd"><pre id="cmd-dryrun" data-testid="cmd-dryrun"></pre><button type="button" data-copy="cmd-dryrun">Copy</button></div>
<label>Reclaim 100% of unreleased escrow after expiry</label>
<div class="cmd"><pre id="cmd-refund" data-testid="cmd-refund"></pre><button type="button" data-copy="cmd-refund">Copy</button></div>
</section>

<section>
<h2>3. Check the result offline</h2>
<p>Paste the JSON printed by the inspect command (or a CLI error) to see whether a refund is available and how much it returns.</p>
<textarea id="paste" spellcheck="false" placeholder='{"id":1003,"status":"Funded","expiry_ts":1800541689,...}' data-testid="paste"></textarea>
<p id="analysis-error" class="error" hidden></p>
<div id="analysis" class="result" hidden data-testid="analysis"><p id="analysis-message"></p><p id="analysis-detail"></p></div>
</section>

<section>
<h2>How the exit works</h2>
<ol>
<li>Every invoice has its own <span class="mono">W...</span> address: version byte 22 &lt;&lt; 3, the 32-byte escrow contract id, the 8-byte big-endian invoice id, and a CRC16-XModem checksum, base32 encoded. No memo is involved.</li>
<li>Funds stay in the <span class="mono">paidmark-escrow</span> contract until the payer approves a milestone, a milestone the contractor marked delivered passes its 7-day review without a dispute, or a dispute is settled by the arbiter the invoice names, by both sides agreeing on a split, or by its deadline. No key can send escrow anywhere except to the invoice's own split recipients or back to its bound payer.</li>
<li>After <span class="mono">expiry_ts</span>, <span class="mono">refund_expired</span> sends the full unreleased balance (funded minus released and minus what a split already returned) back to the payer recorded on the invoice. While a delivered milestone is in review it fails with MilestonePendingReview (#29), and while one is disputed with MilestoneDisputed (#30), so a client cannot take back work that was already delivered. A dispute blocks the refund for at most the <span class="mono">decision_secs</span> of the invoice: after that this command first splits the disputed milestone by <span class="mono">undecided_bps</span> and returns the rest, so an absent arbiter or a silent contractor can never lock the funds.</li>
<li>A plain transfer to a <span class="mono">W...</span> address that was never reconciled is not part of the invoice. Before expiry, ask the escrow arbiter to reconcile it: it checks the transfer event and calls <span class="mono">reconcile_direct_muxed_deposit</span> with that transaction's hash (a deposit a few stroops short after an FX tick is accepted inside the invoice's slippage guard). If it can no longer fund the invoice (a large FX move, a partial payment or a payment after expiry), or for the excess of an overpayment, the arbiter returns it to the sender with <span class="mono">refund_unallocated_deposit</span>, which can only pay out the escrow's unallocated balance and never touches a funded invoice.</li>
</ol>
</section>
</main>
<footer>Generated from deployments/${net}.json (deployed ${escapeHtml(cfg.generatedAt)}). Network passphrase: <span class="mono">${escapeHtml(cfg.networkPassphrase)}</span>. MIT licensed.</footer>
<script type="application/json" id="paidmark-config">${embedJson(config)}</script>
<script>${RECOVERY_SCRIPT}</script>
</body>
</html>
`;
}

export interface RecoveryAudit {
  /** `<script src=...>` tags (any source, the page must be self-contained). */
  externalScripts: number;
  /** `<link rel=stylesheet>` tags and CSS `@import` rules. */
  externalStyles: number;
  /** Other resource URLs (src, href on link, srcset, poster, CSS url()) that are not `data:`. */
  externalResources: string[];
  /** Network APIs referenced in inline scripts. */
  networkApis: string[];
  /** URLs pointing at common CDNs. */
  cdnUrls: string[];
  inlineScripts: number;
  /** A CSP meta tag with `default-src 'none'` is present. */
  hasLockdownCsp: boolean;
  ok: boolean;
}

/** Static check that an HTML file loads nothing from the network. */
export function auditRecoveryHtml(html: string): RecoveryAudit {
  const externalScripts = [...html.matchAll(/<script\b[^>]*\bsrc\s*=/gi)].length;
  const externalStyles =
    [...html.matchAll(/<link\b[^>]*\brel\s*=\s*["']?[^"'>]*stylesheet/gi)].length + [...html.matchAll(/@import\b/gi)].length;
  const externalResources: string[] = [];
  for (const m of html.matchAll(/<(img|iframe|audio|video|source|embed|object|track|input|link|frame)\b[^>]*>/gi)) {
    for (const a of m[0].matchAll(/\b(src|href|data|srcset|poster)\s*=\s*["']?([^"'\s>]+)/gi)) {
      if (!/^data:/i.test(a[2]!)) externalResources.push(`${m[1]} ${a[1]}=${a[2]}`);
    }
  }
  for (const m of html.matchAll(/url\(\s*["']?([^"')]+)/gi)) {
    if (!/^data:/i.test(m[1]!)) externalResources.push(`css url(${m[1]})`);
  }
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1] ?? "");
  const networkApis = new Set<string>();
  for (const s of scripts) {
    for (const m of s.matchAll(/\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts|RTCPeerConnection)\b|\bimport\s*\(/g)) {
      networkApis.add(m[1] ?? "import()");
    }
  }
  const cdnUrls = [
    ...html.matchAll(/https?:\/\/[^\s"'<>]*(?:cdn|unpkg|jsdelivr|cdnjs|googleapis|gstatic|esm\.sh|skypack|bootstrapcdn|cloudflare|fontawesome)[^\s"'<>]*/gi),
  ].map((m) => m[0]);
  const csp = /<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*content\s*=\s*"([^"]*)"/i.exec(html)?.[1] ?? "";
  const hasLockdownCsp = /(^|;)\s*default-src 'none'/.test(csp);
  const inlineScripts = scripts.length;
  return {
    externalScripts,
    externalStyles,
    externalResources,
    networkApis: [...networkApis],
    cdnUrls,
    inlineScripts,
    hasLockdownCsp,
    ok: externalScripts === 0 && externalStyles === 0 && externalResources.length === 0 && networkApis.size === 0 && cdnUrls.length === 0 && hasLockdownCsp,
  };
}

/** Content of the page's CSP meta tag, so a web server can send the same policy as a header. */
export function recoveryCspFromHtml(html: string): string | null {
  return /<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*content\s*=\s*"([^"]*)"/i.exec(html)?.[1] ?? null;
}
