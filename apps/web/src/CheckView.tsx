import { useEffect } from "react";
import type { AppState } from "./api";
import { LedgerCheck } from "./components/LedgerCheck";
import { PageShell } from "./components/Header";
import { ErrorNote } from "./components/ui";

/** `/?view=check`: starts at once, so that the link alone is enough. */
export function CheckView({ state, error }: { state: AppState | null; error: string | null }) {
  useEffect(() => {
    document.title = "Check it yourself | Paidmark";
  }, []);
  return (
    <PageShell wide>
      <div className="space-y-6" data-testid="check-view">
        <section>
          <p className="text-[12px] font-semibold uppercase tracking-[0.14em] text-forest">Check it yourself</p>
          <h1 className="mt-1 text-[28px] font-bold tracking-tight text-balance">Do not take this website's word for it.</h1>
        </section>
        {state ? <LedgerCheck state={state} autoStart /> : <div className="rounded-xl border border-line bg-white p-8 text-[14px] text-ink-faint">{error ? <ErrorNote error={error} /> : "Loading the list of claims..."}</div>}
      </div>
    </PageShell>
  );
}
