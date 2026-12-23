#!/usr/bin/env node
/**
 * Generates recovery/paidmark-refund-exit.html from deployments/testnet.json:
 * a single self-contained page (0 external scripts, 0 stylesheets, 0 CDNs,
 * `default-src 'none'` CSP) that derives CAP-84 W... invoice addresses
 * offline and prints the stellar CLI commands for `refund_expired`.
 *
 * Every recorded W... address is re-derived with @stellar/stellar-sdk before
 * writing. Run by `pnpm build` after the SDK is built.
 *
 * Usage: node scripts/build-recovery.mjs [--check]
 *   --check  fail if the committed file differs from a fresh build
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  RECOVERY_FILE,
  auditRecoveryHtml,
  deriveInvoiceAddress,
  recoveryConfigFromDeployment,
  renderRecoveryHtml,
} from "../packages/sdk/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const deploymentPath = process.env.PAIDMARK_DEPLOYMENTS ?? join(ROOT, "deployments", "testnet.json");
const out = join(ROOT, RECOVERY_FILE);

const deployment = JSON.parse(readFileSync(deploymentPath, "utf8"));
const cfg = recoveryConfigFromDeployment(deployment);
for (const inv of cfg.invoices) {
  const derived = deriveInvoiceAddress(cfg.escrowContractId, inv.invoiceId);
  if (derived !== inv.muxedAddress) {
    throw new Error(`invoice #${inv.invoiceId}: recorded ${inv.muxedAddress} but @stellar/stellar-sdk derives ${derived}`);
  }
}

const html = await renderRecoveryHtml(cfg);
const audit = auditRecoveryHtml(html);
if (!audit.ok) throw new Error(`recovery page is not self-contained: ${JSON.stringify(audit)}`);

if (process.argv.includes("--check")) {
  const current = existsSync(out) ? readFileSync(out, "utf8") : "";
  if (current !== html) {
    console.error(`recovery: ${RECOVERY_FILE} is out of date, run node scripts/build-recovery.mjs`);
    process.exit(1);
  }
  console.log(`recovery: ${RECOVERY_FILE} is up to date`);
} else {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, html);
  console.log(
    `recovery: wrote ${RECOVERY_FILE} (${Buffer.byteLength(html).toLocaleString("en-US")} bytes, ${audit.inlineScripts} inline scripts, ` +
      `0 external scripts, 0 stylesheets, 0 CDN URLs, ${cfg.invoices.length} W... addresses verified against @stellar/stellar-sdk)`,
  );
}
