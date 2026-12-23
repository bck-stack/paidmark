import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { Keypair, encodeMuxedContractAddress } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  RECOVERY_FILE,
  RECOVERY_SCRIPT,
  auditRecoveryHtml,
  recoveryConfigFromDeployment,
  recoveryCspFromHtml,
  renderRecoveryHtml,
  type Deployment,
} from "../src/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const deployment = JSON.parse(readFileSync(join(ROOT, "deployments", "testnet.json"), "utf8")) as Deployment;
const cfg = recoveryConfigFromDeployment(deployment);
const ESCROW = deployment.contracts.escrow.contractId;

interface PageApi {
  paidmarkMuxedAddress(contractId: string, invoiceId: string | number): string;
  decodePaidmarkMuxedAddress(w: string): { contractId: string; invoiceId: string };
  recoveryCommands(
    c: { rpcUrl: string; networkPassphrase: string },
    contractId: string,
    invoiceId: string | number,
    source: string,
  ): { setup: string | null; inspect: string; receipts: string; dryRun: string; refund: string };
  analyzeInvoice(input: unknown, nowSecs?: number): { status: string; refundableStroops: string; canRefundNow: boolean; expired: boolean; message: string };
  describeCliError(text: string): string | null;
  selfCheck(c: unknown): { invoiceId: number; ok: boolean }[];
}

/** Runs the page's inline script without a DOM, exactly as embedded in the HTML. */
function pageApi(script: string): PageApi {
  const ctx = createContext({});
  runInContext(script, ctx);
  return ctx as unknown as PageApi;
}

const inlineScript = (html: string): string => {
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  expect(blocks).toHaveLength(1);
  return blocks[0]!;
};

describe("offline recovery HTML", () => {
  it("has 0 external scripts, stylesheets, CDN URLs or network APIs, and a default-src 'none' CSP", async () => {
    const html = await renderRecoveryHtml(cfg);
    const audit = auditRecoveryHtml(html);
    expect(audit).toMatchObject({ externalScripts: 0, externalStyles: 0, externalResources: [], networkApis: [], cdnUrls: [], hasLockdownCsp: true, ok: true });
    const csp = recoveryCspFromHtml(html)!;
    expect(csp).toMatch(/^default-src 'none'; script-src 'sha256-[A-Za-z0-9+/=]{44}'; style-src 'sha256-/);
    expect(csp).not.toMatch(/unsafe-inline|https?:/);
  });

  it("audit catches external scripts, stylesheets, CDN links and network calls", () => {
    const bad = auditRecoveryHtml(
      `<meta http-equiv="Content-Security-Policy" content="default-src *"><script src="https://cdn.jsdelivr.net/x.js"></script>` +
        `<link rel="stylesheet" href="/a.css"><img src="https://example.com/a.png"><style>@import url(x.css)</style><script>fetch("/x")</script>`,
    );
    expect(bad.ok).toBe(false);
    expect(bad.externalScripts).toBe(1);
    expect(bad.externalStyles).toBe(2);
    expect(bad.cdnUrls).toHaveLength(1);
    expect(bad.networkApis).toEqual(["fetch"]);
    expect(bad.hasLockdownCsp).toBe(false);
    expect(bad.externalResources.length).toBeGreaterThanOrEqual(2);
  });

  it("committed recovery file is byte-identical to a fresh build", async () => {
    expect(readFileSync(join(ROOT, RECOVERY_FILE), "utf8")).toBe(await renderRecoveryHtml(cfg));
  });

  it("inline CRC16-XModem encoder matches @stellar/stellar-sdk for every recorded invoice and edge ids", async () => {
    const page = pageApi(inlineScript(await renderRecoveryHtml(cfg)));
    expect(cfg.invoices.map((i) => i.invoiceId)).toEqual(deployment.invoices.map((i) => i.invoiceId));
    expect(cfg.invoices.at(-1)!.invoiceId).toBe(deployment.usdcShowcase!.invoiceId);
    for (const inv of cfg.invoices) {
      const w = page.paidmarkMuxedAddress(ESCROW, inv.invoiceId);
      expect(w).toBe(encodeMuxedContractAddress(ESCROW, String(inv.invoiceId)));
      expect(w).toBe(inv.muxedAddress);
      expect(page.decodePaidmarkMuxedAddress(w)).toEqual({ contractId: ESCROW, invoiceId: String(inv.invoiceId) });
    }
    for (const id of ["0", "1", "4294967296", "18446744073709551615"]) {
      expect(page.paidmarkMuxedAddress(ESCROW, id)).toBe(encodeMuxedContractAddress(ESCROW, id));
    }
    expect(page.selfCheck(cfg).every((r) => r.ok)).toBe(true);
    expect(() => page.paidmarkMuxedAddress(ESCROW, "18446744073709551616")).toThrow(/u64/);
    expect(() => page.paidmarkMuxedAddress(ESCROW.slice(0, -1) + "A", 1001)).toThrow();
    expect(() => page.paidmarkMuxedAddress(deployment.accounts.taxVault, 1001)).toThrow(/start with C/);
  });

  it("generates permissionless refund_expired CLI commands and refuses secrets or shell metacharacters", () => {
    const page = pageApi(RECOVERY_SCRIPT);
    const c = page.recoveryCommands(cfg, ESCROW, "1003", "rescuer");
    const net = `--rpc-url ${cfg.rpcUrl} --network-passphrase "${cfg.networkPassphrase}"`;
    expect(c.refund).toBe(`stellar contract invoke --id ${ESCROW} --source-account rescuer ${net} --send=yes -- refund_expired --invoice_id 1003`);
    expect(c.inspect).toBe(`stellar contract invoke --id ${ESCROW} --source-account rescuer ${net} --send=no -- get_invoice --invoice_id 1003`);
    expect(c.dryRun).toContain("--send=no -- refund_expired --invoice_id 1003");
    expect(c.receipts).toContain("-- get_receipts --invoice_id 1003");
    expect(c.setup).toBe(`stellar keys generate rescuer --fund ${net}`);
    expect(page.recoveryCommands(cfg, ESCROW, 1001, deployment.deployer).setup).toBeNull();
    const seed = Keypair.random().secret();
    expect(() => page.recoveryCommands(cfg, ESCROW, 1003, seed)).toThrow(/secret key/);
    for (const bad of ["a; rm -rf x", "$(id)", "a b", "", "-x"]) expect(() => page.recoveryCommands(cfg, ESCROW, 1003, bad)).toThrow();
    expect(() => page.recoveryCommands(cfg, ESCROW, "10 03", "rescuer")).toThrow(/whole number/);
  });

  it("reads pasted get_invoice output and reports when refund_expired is available", () => {
    const page = pageApi(RECOVERY_SCRIPT);
    const base = { id: 1003, status: "Funded", expiry_ts: 1_800_541_689, funded_amount: "2403854309", released_amount: "0", refunded_amount: "0", pay_symbol: "XLM", payer: deployment.accounts.demoPayerPasskeyAccount };
    const before = page.analyzeInvoice(JSON.stringify(base), 1_800_000_000);
    expect(before).toMatchObject({ status: "Funded", expired: false, canRefundNow: false, refundableStroops: "2403854309" });
    expect(before.message).toMatch(/InvoiceNotExpired \(#21\)/);
    const after = page.analyzeInvoice({ ...base, status: "PartiallyReleased", released_amount: "1201927154" }, 1_800_541_690);
    expect(after).toMatchObject({ canRefundNow: true, refundableStroops: "1201927155" });
    expect(after.message).toContain("120.1927155 XLM");
    expect(page.analyzeInvoice({ ...base, status: "Completed", released_amount: base.funded_amount }, 1_900_000_000)).toMatchObject({ canRefundNow: false, refundableStroops: "0" });
    expect(() => page.analyzeInvoice("{}", 0)).toThrow(/get_invoice/);
    expect(page.describeCliError("HostError: Error(Contract, #21)")).toBe("InvoiceNotExpired (#21)");
  });
});
