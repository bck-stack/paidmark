/**
 * Live Testnet heartbeat: one read-only verification run against the
 * deployed contracts. Every call is a simulation, so a run submits nothing
 * and spends 0 XLM. Used by `scripts/run-live-heartbeat.mjs` (which records
 * runs in `deployments/live-runs.json`) and by `POST /api/stats/check`.
 */
import type { xdr } from "@stellar/stellar-sdk";
import type { Deployment, EscrowStatsJson, FxHealthJson, InvoiceJson } from "./deployment.js";
import { PaidmarkContractError } from "./errors.js";
import {
  HEARTBEAT_VERSION,
  heartbeatFingerprint,
  reflectorFingerprint,
  type HeartbeatCheck,
  type HeartbeatRun,
  type ReflectorSnapshot,
} from "./fingerprint.js";
import { bytesToHex, randomBytes } from "./bytes.js";
import { buildWebAuthnSigScVal, scv } from "./stellar.js";
import { createSoftwarePasskey, rpIdHash, signWithSoftwarePasskey, type SoftwarePasskey } from "./webauthn.js";

/** The two chain calls a heartbeat needs (satisfied by `PaidmarkStellar`). */
export interface HeartbeatChain {
  latestLedger(): Promise<{ sequence: number; protocolVersion: number }>;
  read<T = unknown>(contractId: string, method: string, args?: xdr.ScVal[]): Promise<{ value: T; cpuInstructions: number }>;
}

export interface HeartbeatInvoiceExpectation {
  id: number;
  /** Any of these statuses passes. */
  statuses: string[];
}

/** #1001 is the Completed proof invoice; #1003 is the funded invoice left open for visitors. */
export const DEFAULT_HEARTBEAT_INVOICES: HeartbeatInvoiceExpectation[] = [
  { id: 1001, statuses: ["Completed"] },
  { id: 1003, statuses: ["Funded", "PartiallyReleased"] },
];

export interface HeartbeatOptions {
  chain: HeartbeatChain;
  deployment: Pick<Deployment, "contracts" | "rpIdPinning">;
  run: number;
  source: "script" | "api";
  /** Demo payer passkey: enables the live `verify_assertion_preview` check on its pinned account. */
  passkey?: { account: string; passkey: SoftwarePasskey } | null;
  invoices?: HeartbeatInvoiceExpectation[];
  now?: () => Date;
}

const errorName = (e: unknown): string =>
  e instanceof PaidmarkContractError ? (e.errorName ?? e.message) : e instanceof Error ? e.message : String(e);

const usd = (e7: string): string => `$${(Number(e7) / 1e7).toFixed(4)}`;

export async function runLiveHeartbeat(opts: HeartbeatOptions): Promise<HeartbeatRun> {
  const { chain, deployment: d } = opts;
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const t0 = Date.now();
  const timed = async <T>(fn: () => Promise<T>): Promise<{ ok: true; value: T; ms: number } | { ok: false; error: string; ms: number }> => {
    const t = Date.now();
    try {
      return { ok: true, value: await fn(), ms: Date.now() - t };
    } catch (e) {
      return { ok: false, error: errorName(e), ms: Date.now() - t };
    }
  };
  const expectations = opts.invoices ?? DEFAULT_HEARTBEAT_INVOICES;
  const escrow = d.contracts.escrow.contractId;
  const factory = d.contracts.accountFactory.contractId;
  const rpId = d.rpIdPinning?.rpId ?? "paidmark.local";

  const passkeyCheck = async () => {
    const challenge = randomBytes(32);
    if (opts.passkey) {
      const sig = await signWithSoftwarePasskey(opts.passkey.passkey, challenge);
      const r = await chain.read<boolean>(opts.passkey.account, "verify_assertion_preview", [scv.bytes(challenge), buildWebAuthnSigScVal(sig)]);
      return { method: "paidmark-passkey-account.verify_assertion_preview", contractId: opts.passkey.account, verified: r.value === true, cpuInstructions: r.cpuInstructions, challengeHex: bytesToHex(challenge) };
    }
    // No demo passkey configured: the stateless factory verifier with a fresh pinned key.
    const pk = await createSoftwarePasskey(rpId);
    const sig = await signWithSoftwarePasskey(pk, challenge);
    const r = await chain.read<boolean>(factory, "verify_assertion", [
      scv.bytes(pk.publicKey),
      scv.bytes(challenge),
      buildWebAuthnSigScVal(sig),
      scv.bytes(await rpIdHash(rpId)),
    ]);
    return { method: "paidmark-account-factory.verify_assertion", contractId: factory, verified: r.value === true, cpuInstructions: r.cpuInstructions, challengeHex: bytesToHex(challenge) };
  };

  const [ledger, fx, stats, passkey, ...invoices] = await Promise.all([
    timed(() => chain.latestLedger()),
    timed(async () => (await chain.read<FxHealthJson>(d.contracts.fxGuard.contractId, "health")).value),
    timed(async () => (await chain.read<EscrowStatsJson>(escrow, "get_stats")).value),
    timed(passkeyCheck),
    ...expectations.map((x) => timed(async () => (await chain.read<InvoiceJson>(escrow, "get_invoice", [scv.u64(x.id)])).value)),
  ]);

  const checks: HeartbeatCheck[] = [];
  const reflector: ReflectorSnapshot | null = fx.ok ? reflectorSnapshotOf(fx.value) : null;
  checks.push(
    reflector
      ? {
          id: "reflector",
          name: "Reflector fiat EUR/USD, USDC and XLM live prices",
          pass: !reflector.stale && [reflector.eur_usd_e7, reflector.usdc_usd_e7, reflector.xlm_usd_e7].every((v) => BigInt(v) > 0n),
          value: `EUR/USD ${usd(reflector.eur_usd_e7)}, USDC ${usd(reflector.usdc_usd_e7)}, XLM ${usd(reflector.xlm_usd_e7)}${reflector.stale ? ", STALE" : ", fresh"}`,
          ms: fx.ms,
        }
      : { id: "reflector", name: "Reflector fiat EUR/USD, USDC and XLM live prices", pass: false, value: fx.ok ? "" : fx.error, ms: fx.ms },
  );
  const second = (name: string, bps: number | undefined, fresh: boolean | undefined) => `${name} ${fresh ? `${bps ?? 0} bps` : "not fresh, skipped"}`;
  checks.push({
    id: "second-source",
    name: "Second price source: Chainlink for EUR, RedStone for XLM and USDC (no divergence)",
    pass: reflector !== null && !reflector.diverged,
    value:
      reflector && fx.ok
        ? `Chainlink EUR ${usd(reflector.chainlink_eur_usd_e7 ?? "0")}, RedStone XLM ${usd(reflector.redstone_xlm_usd_e7)}, USDC ${usd(reflector.redstone_usdc_usd_e7)}; apart from Reflector: ${[
            second("EUR", fx.value.eur_deviation_bps, fx.value.secondary_eur_fresh),
            second("XLM", fx.value.xlm_deviation_bps, fx.value.secondary_fresh),
            second("USDC", fx.value.usdc_deviation_bps, fx.value.secondary_fresh),
          ].join(", ")} (limit ${fx.value.max_deviation_bps ?? 0} bps)${reflector.diverged ? ", DIVERGED" : ""}`
        : "no price data",
    ms: fx.ms,
  });
  checks.push({
    id: "depeg",
    name: "USDC depeg guard (fx-guard.health)",
    pass: reflector?.usdc_depeg_healthy === true,
    value: reflector ? (reflector.usdc_depeg_healthy ? `USDC ${usd(reflector.usdc_usd_e7)} inside the peg band` : "USDC outside the peg band") : "no price data",
    ms: fx.ms,
  });
  checks.push(
    stats.ok
      ? {
          id: "stats",
          name: "paidmark-escrow.get_stats",
          pass: Number(stats.value.total_invoices) > 0 && Number(stats.value.completed_invoices) > 0,
          value: `${stats.value.total_invoices} invoices, ${stats.value.funded_invoices} funded, ${stats.value.completed_invoices} completed, next id ${stats.value.next_invoice_id}`,
          ms: stats.ms,
        }
      : { id: "stats", name: "paidmark-escrow.get_stats", pass: false, value: stats.error, ms: stats.ms },
  );
  const invoiceRows = expectations.map((x, i) => {
    const r = invoices[i]!;
    const status = r.ok ? (r.value as InvoiceJson).status : null;
    checks.push({
      id: `invoice-${x.id}`,
      name: `Invoice #${x.id} is ${x.statuses.join(" or ")}`,
      pass: status !== null && x.statuses.includes(status),
      value: r.ok ? `#${x.id} ${status}, funded ${(r.value as InvoiceJson).funded_amount} stroops` : r.error,
      ms: r.ms,
    });
    return { id: x.id, status, expected: x.statuses };
  });
  checks.push(
    passkey.ok
      ? {
          id: "secp256r1",
          name: "Live secp256r1 WebAuthn verification",
          pass: passkey.value.verified,
          value: `${passkey.value.method} on ${passkey.value.contractId.slice(0, 6)}...: ${passkey.value.verified ? "verified" : "rejected"} (${passkey.value.cpuInstructions.toLocaleString("en-US")} CPU instructions)`,
          ms: passkey.ms,
        }
      : { id: "secp256r1", name: "Live secp256r1 WebAuthn verification", pass: false, value: passkey.error, ms: passkey.ms },
  );

  const passed = checks.filter((c) => c.pass).length;
  const body: Omit<HeartbeatRun, "fingerprint"> = {
    version: HEARTBEAT_VERSION,
    run: opts.run,
    source: opts.source,
    network: "stellar-testnet",
    startedAt,
    ledger: ledger.ok ? ledger.value.sequence : 0,
    protocolVersion: ledger.ok ? ledger.value.protocolVersion : 0,
    elapsedMs: Date.now() - t0,
    xlmSpent: "0",
    pass: ledger.ok && passed === checks.length,
    passed,
    total: checks.length,
    reflector,
    reflectorFingerprint: reflector ? await reflectorFingerprint(reflector) : null,
    escrowStats: stats.ok ? { ...stats.value } : null,
    invoices: invoiceRows,
    passkey: passkey.ok ? passkey.value : null,
    checks,
  };
  return { ...body, fingerprint: await heartbeatFingerprint(body) };
}

/** The fingerprinted oracle snapshot of one `fx-guard.health` result. */
export function reflectorSnapshotOf(h: FxHealthJson): ReflectorSnapshot {
  return {
    eur_usd_e7: String(h.eur_usd_e7),
    usdc_usd_e7: String(h.usdc_usd_e7),
    xlm_usd_e7: String(h.xlm_usd_e7),
    oldest_timestamp: String(h.oldest_timestamp),
    usdc_depeg_healthy: h.usdc_depeg_healthy === true,
    stale: h.stale === true,
    redstone_xlm_usd_e7: String(h.secondary_xlm_usd_e7 ?? "0"),
    redstone_usdc_usd_e7: String(h.secondary_usdc_usd_e7 ?? "0"),
    ...(h.secondary_eur_usd_e7 === undefined ? {} : { chainlink_eur_usd_e7: String(h.secondary_eur_usd_e7) }),
    diverged: h.diverged === true,
  };
}

/** Shape of `deployments/live-runs.json`. */
export interface LiveRunsFile {
  project: string;
  network: string;
  description: string;
  escrowContractId: string;
  fingerprint: string;
  updatedAt: string;
  runs: HeartbeatRun[];
}

export const LIVE_RUNS_FILE = "deployments/live-runs.json";
