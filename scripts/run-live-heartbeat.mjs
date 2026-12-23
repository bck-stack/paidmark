#!/usr/bin/env node
/**
 * Autonomous live Testnet heartbeat. Runs N consecutive read-only checks
 * against the deployed contracts (0 XLM spent, nothing submitted):
 *
 * - Reflector fiat EUR/USD, USDC and XLM prices and staleness via paidmark-fx-guard.health,
 * - the cross-check against Chainlink (EUR) and RedStone (XLM, USDC), no divergence beyond the guard,
 * - the USDC depeg guard,
 * - paidmark-escrow.get_stats,
 * - invoice #1001 (Completed) and #1003 (Funded),
 * - a live secp256r1 WebAuthn check: paidmark-passkey-account.verify_assertion_preview
 *   on the RP-ID-pinned demo payer when its Testnet passkey is in .env, otherwise
 *   paidmark-account-factory.verify_assertion with a fresh pinned key.
 *
 * Each run gets a SHA-256 fingerprint over the canonical JSON of its record,
 * and all runs are appended to deployments/live-runs.json.
 *
 * Usage: node scripts/run-live-heartbeat.mjs [--runs 15] [--interval 5000] [--out deployments/live-runs.json] [--keep 200]
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PaidmarkStellar,
  fingerprintOf,
  importSoftwarePasskey,
  runLiveHeartbeat,
  verifyHeartbeatRun,
} from "../packages/sdk/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const runs = Number(flag("--runs", "15"));
const interval = Number(flag("--interval", "5000"));
const keep = Number(flag("--keep", "200"));
const out = resolve(ROOT, flag("--out", join("deployments", "live-runs.json")));
if (!Number.isInteger(runs) || runs < 1 || runs > 500) throw new Error("--runs must be 1 to 500");
if (!Number.isFinite(interval) || interval < 0) throw new Error("--interval must be >= 0 ms");

/** Reads only the demo payer entries from .env; nothing is printed or written. */
function demoPayerFromEnv() {
  const env = { ...process.env };
  const file = join(ROOT, ".env");
  if (existsSync(file)) {
    for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = /^(PAIDMARK_DEMO_PAYER_ACCOUNT|PAIDMARK_DEMO_PAYER_PASSKEY)=(.*)$/.exec(raw.trim());
      if (m && env[m[1]] === undefined) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
  if (!env.PAIDMARK_DEMO_PAYER_ACCOUNT || !env.PAIDMARK_DEMO_PAYER_PASSKEY) return null;
  return { account: env.PAIDMARK_DEMO_PAYER_ACCOUNT, b64: env.PAIDMARK_DEMO_PAYER_PASSKEY };
}

async function main() {
  const deployment = JSON.parse(readFileSync(join(ROOT, "deployments", "testnet.json"), "utf8"));
  const chain = new PaidmarkStellar({ rpcUrl: deployment.rpcUrl, readSource: deployment.accounts.relayer });
  const demo = demoPayerFromEnv();
  const passkey = demo
    ? { account: demo.account, passkey: await importSoftwarePasskey(JSON.parse(Buffer.from(demo.b64, "base64").toString("utf8"))) }
    : null;
  console.log(
    `Paidmark live heartbeat: ${runs} run(s) against escrow ${deployment.contracts.escrow.contractId.slice(0, 8)}..., ` +
      `secp256r1 check via ${passkey ? `verify_assertion_preview on ${passkey.account.slice(0, 6)}...` : "factory verify_assertion (no demo passkey in .env)"}\n`,
  );

  const existing = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null;
  // Runs belong to one escrow deployment; after a redeploy the log starts over.
  const sameEscrow = existing?.escrowContractId === deployment.contracts.escrow.contractId;
  if (existing && !sameEscrow) console.log(`previous log was for escrow ${String(existing.escrowContractId).slice(0, 8)}...; starting a fresh log for the new deployment\n`);
  const previous = sameEscrow && Array.isArray(existing?.runs) ? existing.runs : [];
  const fresh = [];
  for (let i = 0; i < runs; i++) {
    if (i > 0 && interval > 0) await new Promise((r) => setTimeout(r, interval));
    const run = await runLiveHeartbeat({ chain, deployment, run: previous.length + fresh.length + 1, source: "script", passkey });
    if (!(await verifyHeartbeatRun(run))) throw new Error("fingerprint did not verify");
    fresh.push(run);
    const failed = run.checks.filter((c) => !c.pass).map((c) => `${c.id}: ${c.value}`);
    console.log(
      `${run.pass ? "PASS" : "FAIL"}  run ${String(run.run).padStart(3)}  ledger ${run.ledger}  ${run.passed}/${run.total}  ${run.elapsedMs} ms  sha256 ${run.fingerprint.slice(0, 16)}...` +
        (failed.length ? `\n      ${failed.join("\n      ")}` : ""),
    );
  }

  const all = [...previous, ...fresh].slice(-keep);
  const file = {
    project: "paidmark",
    network: "testnet",
    description:
      "Live read-only Testnet heartbeat runs (0 XLM each) written by scripts/run-live-heartbeat.mjs. Each run's fingerprint is SHA-256 over the canonical JSON (sorted keys, no whitespace) of the run without its fingerprint field; the file fingerprint covers the runs array.",
    escrowContractId: deployment.contracts.escrow.contractId,
    fingerprint: await fingerprintOf(all),
    updatedAt: new Date().toISOString(),
    runs: all,
  };
  writeFileSync(out, JSON.stringify(file, null, 2) + "\n");
  const passing = fresh.filter((r) => r.pass).length;
  console.log(`\n${passing}/${fresh.length} runs passed, ${all.length} runs recorded in ${out.slice(ROOT.length + 1).replace(/\\/g, "/")}, 0 XLM spent`);
  return passing === fresh.length ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
