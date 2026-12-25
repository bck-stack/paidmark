import { useCallback, useEffect, useState } from "react";
import { bytesToHex, canonicalJson, fromE7, heartbeatFingerprint, reflectorFingerprint, utf8 } from "@paidmark/sdk/browser";
import { api, explorerContract, type StatsInfo } from "./api";
import { PageShell } from "./components/Header";
import { Badge, Button, Card, CardHeader, ErrorNote, KV } from "./components/ui";
import { useMode } from "./mode";

type Verdict = { ok: boolean; local: string; runsOk: number; runsTotal: number; steps: { label: string; ok: boolean }[] };

async function digestHex(text: string): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(text) as BufferSource)));
}

const usd2 = (e7: string): string => `$${fromE7(e7, 2)}`;

/** Live public stats (`/?view=stats`): cumulative on-chain totals, invariants and the heartbeat run log. */
export function StatsView() {
  const { mode } = useMode();
  const [info, setInfo] = useState<StatsInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [lastRun, setLastRun] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setInfo(await api.stats());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
    document.title = "Live stats | Paidmark";
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [load]);

  const runNow = async () => {
    setBusy("run");
    setError(null);
    try {
      const run = await api.statsCheck();
      setLastRun(`Run ${run.run}: ${run.passed}/${run.total} ${run.pass ? "PASS" : "FAIL"} at ledger ${run.ledger} in ${run.elapsedMs} ms, 0 XLM spent`);
      setVerdict(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const verify = async () => {
    if (!info) return;
    setBusy("verify");
    try {
      const local = await digestHex(canonicalJson(info.snapshot));
      const { fingerprint: fx, ...prices } = info.snapshot.reflector;
      const runChecks = await Promise.all(info.heartbeat.runs.map(async ({ fingerprintValid: _v, ...run }) => (await heartbeatFingerprint(run)) === run.fingerprint));
      const runsOk = runChecks.filter(Boolean).length;
      const steps = [
        { label: "crypto.subtle SHA-256 of the canonical stats snapshot equals the published fingerprint", ok: local === info.sha256 },
        { label: "Reflector, Chainlink and RedStone price fingerprint recomputed in this browser", ok: (await reflectorFingerprint(prices)) === fx },
        { label: `${runsOk}/${runChecks.length} heartbeat run fingerprints recomputed in this browser`, ok: runsOk === runChecks.length && runChecks.length > 0 },
        { label: "Escrow invariant: 0 stroops stranded", ok: info.snapshot.strandedStroops === "0" },
      ];
      setVerdict({ ok: steps.every((s) => s.ok), local, runsOk, runsTotal: runChecks.length, steps });
    } finally {
      setBusy(null);
    }
  };

  if (!info) {
    return (
      <PageShell wide>
        {error ? (
          <ErrorNote error={error} />
        ) : (
          <div className="space-y-6" data-testid="stats-loading" aria-busy="true">
            <div>
              <p className="text-[12px] font-semibold uppercase tracking-[0.14em] text-forest">Live Stats</p>
              <p className="mt-1 text-[28px] font-bold tracking-tight">Reading every invoice from Stellar Testnet...</p>
            </div>
            <div className="grid animate-pulse gap-3 sm:grid-cols-3 lg:grid-cols-6">
              {Array.from({ length: 6 }, (_, i) => (
                <div key={i} className="h-[104px] rounded-xl border border-line bg-white" />
              ))}
            </div>
            <div className="grid animate-pulse gap-6 lg:grid-cols-2">
              <div className="h-[260px] rounded-xl border border-line bg-white" />
              <div className="h-[260px] rounded-xl border border-line bg-white" />
            </div>
          </div>
        )}
      </PageShell>
    );
  }

  const s = info.snapshot;
  const runs = [...info.heartbeat.runs].reverse();
  const metrics: { label: string; value: string; note: string; testId: string }[] = [
    { label: mode === "plain" ? "Face ID accounts opened" : "Passkey accounts deployed", value: String(s.passkeyAccounts), note: "paidmark-account-factory.total_accounts", testId: "stat-passkeys" },
    { label: "Invoices", value: String(s.invoices.total), note: `${s.invoices.funded} funded, ${s.invoices.completed} completed`, testId: "stat-invoices" },
    { label: mode === "plain" ? "Total paid in" : "Total USD settled", value: usd2(s.totalSettledUsdE7), note: "USD locked at funding (get_stats)", testId: "stat-usd" },
    { label: "Milestones released", value: String(s.invoices.milestonesReleased), note: `${s.invoices.directReconciliations} memo-less direct reconciliations`, testId: "stat-milestones" },
    { label: mode === "plain" ? "Money lost to rounding" : "Stroops stranded", value: s.strandedStroops, note: "locked-escrow invariant: tracked balance = sum held, funded = released + held + refunded", testId: "stat-stranded" },
    { label: "Ledger TTL", value: s.ttl.status, note: s.ttl.estimatedExpiry ? `earliest entry lives to ${s.ttl.estimatedExpiry.slice(0, 10)}` : "no TTL record", testId: "stat-ttl" },
  ];

  return (
    <PageShell wide>
      <div className="space-y-6" data-testid="stats-view">
        <section>
          <p className="text-[12px] font-semibold uppercase tracking-[0.14em] text-forest">Live Stats</p>
          <h1 className="mt-1 text-[28px] font-bold tracking-tight">{mode === "plain" ? "Every number here is read live from the blockchain." : "Cumulative on-chain stats from paidmark-escrow and paidmark-account-factory."}</h1>
          <p className="mt-1 text-[13px] text-ink-faint">
            Ledger {s.ledger.sequence.toLocaleString("en-US")}, protocol {s.ledger.protocolVersion}, read {info.generatedAt.replace("T", " ").slice(0, 19)} UTC. Read-only, 0 XLM spent.
          </p>
        </section>

        <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {metrics.map((m) => (
            <div key={m.label} className="min-w-0 rounded-xl border border-line bg-white p-4" data-testid={m.testId}>
              <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">{m.label}</p>
              <p className={`num mt-1 text-[24px] font-bold tracking-tight ${m.testId === "stat-stranded" && m.value === "0" ? "text-forest" : ""}`}>{m.value}</p>
              <p className="mt-0.5 text-[11px] leading-snug text-ink-faint">{m.note}</p>
            </div>
          ))}
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader title="Stats SHA-256" subtitle="SHA-256 over the canonical JSON of the snapshot above" right={<Badge tone={s.strandedStroops === "0" ? "forest" : "brick"}>{s.strandedStroops} stroops stranded</Badge>} />
            <div className="space-y-3 p-5">
              <p className="mono text-[13px] break-all text-balance" data-testid="stats-sha256">
                {info.sha256}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button variant="forest" onClick={verify} busy={busy === "verify"} disabled={busy !== null} testId="verify-stats">
                  Verify Stats SHA-256
                </Button>
                <Button variant="cobalt" onClick={runNow} busy={busy === "run"} disabled={busy !== null} testId="run-live-check">
                  Run Live Check Now
                </Button>
              </div>
              {lastRun && (
                <p className="text-[12px] font-semibold text-forest" data-testid="live-check-result">
                  {lastRun}
                </p>
              )}
              {verdict && (
                <div className={`rounded-lg border p-3 text-[13px] ${verdict.ok ? "border-forest/30 bg-forest-wash text-forest" : "border-brick/30 bg-brick-wash text-brick"}`} data-testid="stats-verdict">
                  <p className="text-[14px] font-bold">{verdict.ok ? "STATS INTEGRITY VERIFIED" : "STATS INTEGRITY MISMATCH"}</p>
                  <ul className="mt-1 space-y-0.5">
                    {verdict.steps.map((x) => (
                      <li key={x.label}>
                        {x.ok ? "PASS" : "FAIL"}: {x.label}
                      </li>
                    ))}
                  </ul>
                  <p className="mono mt-1 text-[11px] break-all text-balance">browser sha256 {verdict.local}</p>
                </div>
              )}
              <ErrorNote error={error} />
            </div>
          </Card>

          <Card>
            <CardHeader title="Escrow invariants and Reflector" subtitle="Tracked escrow balance vs what every invoice still holds" />
            <div className="p-5">
              <div className="divide-y divide-line">
                {s.escrowBalance.map((b) => (
                  <KV
                    key={b.token}
                    k={`${b.asset}: tracked = held`}
                    v={
                      <span className={b.invariantHolds ? "text-forest" : "text-brick"}>
                        {fromE7(b.trackedStroops, 7)} = {fromE7(b.heldStroops, 7)} {b.asset} ({b.strandedStroops} stranded)
                      </span>
                    }
                  />
                ))}
                {s.escrowBalance.some((b) => b.unallocatedStroops !== "0") && (
                  <KV k="Unallocated deposits awaiting reconcile" v={s.escrowBalance.map((b) => `${fromE7(b.unallocatedStroops, 7)} ${b.asset}`).join(", ")} />
                )}
              </div>
              <p className="mt-2 text-[11px] leading-snug text-ink-faint" data-testid="stranded-scope">
                {mode === "plain"
                  ? "\"0 stroops stranded\" covers money locked into invoices. If someone sends more than an invoice asks for straight to its W... address, the invoice locks only what it is owed and the extra stays unallocated in the contract, listed above."
                  : "0 stroops stranded is the locked-escrow accounting invariant (funded = released + held + refunded per invoice; tracked = sum held per token). A direct W... transfer that overpays is locked as unallocated.min(target) by reconcile_direct_muxed_deposit; any excess stays unallocated in the contract balance (balance - tracked)."}
              </p>
              <div className="divide-y divide-line">
                <KV k="TTL (earliest recorded entry)" v={`ledger ${s.ttl.minLiveUntilLedger.toLocaleString("en-US")}, ${s.ttl.ledgersRemaining.toLocaleString("en-US")} ledgers left`} />
                <KV k="Reflector EUR/USD / USDC / XLM" v={`$${fromE7(s.reflector.eur_usd_e7, 4)} / $${fromE7(s.reflector.usdc_usd_e7, 4)} / $${fromE7(s.reflector.xlm_usd_e7, 4)}`} />
                {s.reflector.chainlink_eur_usd_e7 !== undefined && <KV k="Chainlink EUR/USD" v={`$${fromE7(s.reflector.chainlink_eur_usd_e7, 4)}`} />}
                <KV k="RedStone XLM / USDC" v={`$${fromE7(s.reflector.redstone_xlm_usd_e7 ?? "0", 4)} / $${fromE7(s.reflector.redstone_usdc_usd_e7 ?? "0", 4)} (${s.reflector.diverged ? "diverged" : "agrees with Reflector"})`} />
                <KV k="Oracle" v={`${s.reflector.stale ? "stale" : "fresh"}, USDC peg ${s.reflector.usdc_depeg_healthy ? "healthy" : "broken"}`} />
                <div className="py-1.5 text-[13px]">
                  <p className="text-ink-faint">Reflector SHA-256</p>
                  {/* Own full-width row: one line on desktop, even halves on a phone. */}
                  <p
                    className="mono mt-1 w-full rounded-md border border-line bg-paper px-2.5 py-1.5 text-[11.5px] leading-relaxed break-all text-balance text-ink"
                    data-testid="reflector-sha256"
                  >
                    {s.reflector.fingerprint}
                  </p>
                </div>
                <KV k="Escrow" v={<a className="mono text-[12px] text-cobalt hover:underline" href={explorerContract(s.contracts.escrow)} target="_blank" rel="noreferrer">{s.contracts.escrow.slice(0, 6)}...{s.contracts.escrow.slice(-6)}</a>} />
              </div>
            </div>
          </Card>
        </div>

        <Card>
          <CardHeader
            title="Live Testnet heartbeat"
            subtitle={`${info.heartbeat.recorded} runs recorded in ${info.heartbeat.file} by scripts/run-live-heartbeat.mjs, ${info.heartbeat.session} run(s) from this server. ${info.heartbeat.passing}/${info.heartbeat.runs.length} passing, ${info.heartbeat.validFingerprints}/${info.heartbeat.runs.length} fingerprints valid.`}
          />
          <div className="overflow-x-auto" data-testid="heartbeat-scroll">
            <table className="w-full min-w-[960px] table-fixed text-left text-[12px]" data-testid="heartbeat-table">
              <colgroup>
                <col className="w-[72px]" />
                <col className="w-[84px]" />
                <col className="w-[168px]" />
                <col className="w-[108px]" />
                <col className="w-[118px]" />
                <col className="w-[150px]" />
                <col className="w-[84px]" />
                <col />
              </colgroup>
              <thead className="bg-paper text-[11px] uppercase tracking-wide text-ink-faint">
                <tr>
                  <th className="px-4 py-2">Run</th>
                  <th className="px-4 py-2">Source</th>
                  <th className="px-4 py-2">Started (UTC)</th>
                  <th className="px-4 py-2">Ledger</th>
                  <th className="px-4 py-2">Checks</th>
                  <th className="px-4 py-2">XLM / EUR</th>
                  <th className="px-4 py-2">Time</th>
                  <th className="py-2 pr-5 pl-4" data-testid="heartbeat-sha-header">SHA-256</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={`${r.source}-${r.run}-${r.fingerprint}`} className="border-t border-line" data-testid="heartbeat-row">
                    <td className="num px-4 py-2 font-semibold">#{r.run}</td>
                    <td className="px-4 py-2">{r.source}</td>
                    <td className="num px-4 py-2">{r.startedAt.replace("T", " ").slice(0, 19)}</td>
                    <td className="num px-4 py-2">{r.ledger.toLocaleString("en-US")}</td>
                    <td className="px-4 py-2">
                      <Badge tone={r.pass ? "forest" : "brick"}>
                        {r.passed}/{r.total} {r.pass ? "PASS" : "FAIL"}
                      </Badge>
                    </td>
                    <td className="num px-4 py-2">{r.reflector ? `$${fromE7(r.reflector.xlm_usd_e7, 4)} / $${fromE7(r.reflector.eur_usd_e7 ?? "0", 4)}` : "n/a"}</td>
                    <td className="num px-4 py-2">{r.elapsedMs} ms</td>
                    <td className="py-2 pr-5 pl-4" data-testid="heartbeat-sha">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="mono min-w-0 truncate" title={r.fingerprint}>
                          {r.fingerprint.slice(0, 16)}...{r.fingerprint.slice(-6)}
                        </span>
                        <Badge tone={r.fingerprintValid ? "forest" : "brick"}>{r.fingerprintValid ? "verified" : "invalid"}</Badge>
                      </span>
                    </td>
                  </tr>
                ))}
                {runs.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-4 py-6 text-ink-faint">
                      No runs yet. Run node scripts/run-live-heartbeat.mjs --runs 15 or press Run Live Check Now.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      </div>
    </PageShell>
  );
}
