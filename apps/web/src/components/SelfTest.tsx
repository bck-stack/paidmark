import { useState } from "react";
import { api, type SelfTestResult } from "../api";
import { useMode } from "../mode";
import { Badge, Button, ErrorNote } from "./ui";

export function SelfTest() {
  const { copy, mode } = useMode();
  const LABELS = copy.selfTestLabels;
  const [result, setResult] = useState<SelfTestResult | null>(null);
  const [shown, setShown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setError(null);
    setResult(null);
    setShown(0);
    try {
      const r = await api.selfTest();
      setResult(r);
      for (let i = 1; i <= r.checks.length; i++) {
        await new Promise((res) => setTimeout(res, 140));
        setShown(i);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-xl border border-line bg-white" data-testid="self-test">
      <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold">{copy.selfTestTitle}</h2>
          <p className="text-[13px] text-ink-faint">{copy.selfTestSubtitle}</p>
        </div>
        <div className="flex items-center gap-3">
          {result && shown === result.total && (
            <span data-testid="self-test-summary">
              <Badge tone={result.pass ? "forest" : "brick"}>
                {result.passed}/{result.total} PASS · {(result.elapsedMs / 1000).toFixed(1)} s · {result.xlmSpent} XLM spent
              </Badge>
            </span>
          )}
          <Button variant="secondary" onClick={run} busy={busy} testId="run-self-test">
            {mode === "plain" ? "Run the Check" : "Run 5-Second Live Protocol 30 Check"}
          </Button>
        </div>
      </div>
      {(busy || result) && (
        <ol className="border-t border-line">
          {LABELS.map((label, i) => {
            const c = result?.checks[i];
            const visible = c && i < shown;
            return (
              <li key={i} className="flex flex-wrap items-center gap-3 border-b border-line px-5 py-2.5 last:border-b-0">
                <span className="w-14 shrink-0">
                  {visible ? <Badge tone={c.pass ? "forest" : "brick"}>{c.pass ? "PASS" : "FAIL"}</Badge> : <Badge>...</Badge>}
                </span>
                <span className="w-[330px] shrink-0 text-[13px] font-medium">{label}</span>
                <span className="min-w-0 flex-1 text-[13px] text-ink-soft num break-anywhere">{visible ? c.value : "running"}</span>
                <span className="mono shrink-0 text-[12px] text-ink-faint">{visible ? `${c.ms} ms` : ""}</span>
              </li>
            );
          })}
        </ol>
      )}
      {error && (
        <div className="px-5 pb-4">
          <ErrorNote error={error} />
        </div>
      )}
    </section>
  );
}
