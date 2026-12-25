import { useEffect, useRef, useState } from "react";
import { STELLAR_TESTNET, checkCode, checkProofs, horizonReader, type CodeCheck, type ProofCheck } from "@paidmark/sdk/browser";
import type { AppState } from "../api";
import { useMode } from "../mode";
import { Badge, Button, Card, CardHeader, ErrorNote, TxLink } from "./ui";

type Contracts = AppState["deployment"]["contracts"];

const codeList = (c: Contracts): { name: string; wasmHash: string; contractId?: string }[] => [
  { name: "paidmark-escrow", ...c.escrow },
  { name: "paidmark-fx-guard", ...c.fxGuard },
  { name: "paidmark-account-factory", ...c.accountFactory },
  ...(c.income ? [{ name: "paidmark-income", ...c.income }] : []),
  { name: "paidmark-passkey-account", wasmHash: c.passkeyAccount.wasmHash },
  ...(c.depositBox ? [{ name: "paidmark-deposit-box", wasmHash: c.depositBox.wasmHash }] : []),
];

/**
 * The visitor's own browser asks Stellar's public servers about every recorded transaction and
 * hashes the contract code they return. This site supplies the list of claims, never an answer.
 */
export function LedgerCheck({ state, autoStart = false }: { state: AppState; autoStart?: boolean }) {
  const { mode } = useMode();
  const [checks, setChecks] = useState<Map<number, ProofCheck>>(new Map());
  const [code, setCode] = useState<CodeCheck[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ ms: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { proofs, contracts } = state.deployment;

  const run = async () => {
    setBusy(true);
    setDone(null);
    setError(null);
    setChecks(new Map());
    setCode(null);
    const started = performance.now();
    try {
      await Promise.all([
        checkCode(STELLAR_TESTNET.rpcUrl, codeList(contracts)).then(setCode),
        checkProofs(horizonReader(STELLAR_TESTNET.horizonUrl), state.deployment, (c) => setChecks((m) => new Map(m).set(c.step, c))),
      ]);
      setDone({ ms: performance.now() - started });
    } catch (e) {
      setError(`Stellar's server gave no answer (${e instanceof Error ? e.message : String(e)}). Press the button to ask again.`);
    } finally {
      setBusy(false);
    }
  };

  const started = useRef(false);
  useEffect(() => {
    if (!autoStart || started.current) return;
    started.current = true;
    void run();
  });

  const results = [...checks.values()];
  const confirmed = results.filter((c) => c.problems.length === 0).length;
  const unanswered = results.filter((c) => c.unanswered).length;
  const wrong = results.length - confirmed - unanswered + (code?.filter((c) => !c.ok).length ?? 0);
  const transactions = results.reduce((n, c) => n + c.transactions, 0);

  return (
    <Card>
      <CardHeader
        title={mode === "plain" ? "Ask Stellar yourself" : "Verify against the public ledger, from this browser"}
        subtitle={
          mode === "plain"
            ? "Your browser asks Stellar's own servers about every payment listed here. Paidmark only supplies the list, never the answers."
            : "Horizon confirms outcome, ledger, contract, function, invoice and fee bump of every recorded transaction; the RPC returns the contract code, which is hashed here with SHA-256."
        }
        right={
          <Button variant="forest" busy={busy} onClick={() => void run()} testId="ledger-check-run">
            {done || error ? "Ask again" : "Ask Stellar now"}
          </Button>
        }
      />
      {(busy || done || error) && (
        <div className="space-y-4 px-5 py-4 text-[13px]">
          <div data-testid="ledger-check-summary" aria-live="polite">
            <p className="num text-[26px] leading-tight font-bold tracking-tight">
              <span className={wrong ? "text-brick" : "text-forest"}>{confirmed}</span> of {proofs.length} confirmed
            </p>
            <p className="mt-1 text-ink-soft">
              {wrong > 0 && `${wrong} not as claimed. `}
              {unanswered > 0 && `${unanswered} without an answer from Stellar, ask again. `}
              {done && !wrong && !unanswered
                ? `Stellar has all ${transactions} transactions as described, and the code it runs is the code recorded here. Asked from this browser in ${(done.ms / 1000).toFixed(1)} seconds.`
                : busy && "Asking horizon-testnet.stellar.org and soroban-testnet.stellar.org..."}
            </p>
            <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-paper" aria-hidden>
              <div className={`h-full transition-[width] duration-300 ${wrong ? "bg-brick" : "bg-forest"}`} style={{ width: `${(100 * results.length) / Math.max(1, proofs.length)}%` }} />
            </div>
          </div>
          {code && (
            <ul className="divide-y divide-line rounded-lg border border-line" data-testid="ledger-check-code">
              {code.map((c) => (
                <li key={c.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                  <Badge tone={c.ok ? "forest" : "brick"}>{c.ok ? "Same code" : "Differs"}</Badge>
                  <span className="font-semibold">{c.name}</span>
                  <span className="mono break-anywhere text-[12px] text-ink-faint sm:ml-auto">
                    {c.computed ? `${c.bytes.toLocaleString("en-US")} bytes, SHA-256 ${c.computed.slice(0, 16)}...` : "no such code on the ledger"}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <ul className="divide-y divide-line rounded-lg border border-line" data-testid="ledger-check-list">
            {[...proofs]
              .sort((a, b) => a.step - b.step)
              .map((p) => {
                const c = checks.get(p.step);
                const tone = !c ? "muted" : c.problems.length === 0 ? "forest" : c.unanswered ? "ochre" : "brick";
                return (
                  <li key={p.step} className="flex flex-wrap items-start gap-x-3 gap-y-1 px-3 py-2 sm:flex-nowrap">
                    <span className="w-[86px] shrink-0">
                      <Badge tone={tone}>{!c ? "..." : c.problems.length === 0 ? "Confirmed" : c.unanswered ? "No answer" : "Not so"}</Badge>
                    </span>
                    <span className="min-w-0 flex-1 basis-full break-anywhere sm:basis-auto">
                      {p.title}
                      {c && c.problems.length > 0 && <span className="block text-brick">{c.problems.join("; ")}</span>}
                    </span>
                    <span className="shrink-0">
                      <TxLink hash={p.txHash} />
                    </span>
                  </li>
                );
              })}
          </ul>
        </div>
      )}
      <div className="px-5 pb-4">
        <ErrorNote error={error} />
        <p className={`text-[13px] text-ink-faint ${busy || done || error ? "" : "pt-4"}`}>
          The same check without this website: <span className="mono break-anywhere text-[12px]">pnpm paidmark proofs</span> and{" "}
          <span className="mono break-anywhere text-[12px]">pnpm paidmark verify-deployment</span>
        </p>
      </div>
    </Card>
  );
}
