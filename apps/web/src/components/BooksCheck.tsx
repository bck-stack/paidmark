import { useState } from "react";
import { fromE7 } from "@paidmark/sdk/browser";
import { api, type AuditReport } from "../api";
import { useAmount, useMode } from "../mode";
import { Badge, Button, Card, CardHeader, ErrorNote } from "./ui";

/** Recomputes every invoice of the escrow from the contract's own storage and compares the total with its balance. */
export function BooksCheck() {
  const { mode } = useMode();
  const money = useAmount();
  const [report, setReport] = useState<AuditReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setReport(await api.audit());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card>
      <CardHeader
        title="Do the books add up?"
        subtitle={
          mode === "plain"
            ? "Every invoice is added up again from what Stellar stores, and compared with the money the escrow really holds."
            : "Replays every get_receipts against get_invoice, then compares the sum with tracked_balance and the token balance of the escrow."
        }
        right={
          <Button variant="cobalt" busy={busy} onClick={() => void run()} testId="audit-run">
            Check now
          </Button>
        }
      />
      <div className="space-y-2 px-5 py-4 text-[13px]">
        {report && (
          <div data-testid="audit-result">
            <p className="flex flex-wrap items-center gap-2">
              <Badge tone={report.ok ? "forest" : "brick"}>{report.ok ? "Adds up" : "Does not add up"}</Badge>
              <span>
                {report.invoices.length} invoices, {report.checks} comparisons at ledger {report.ledger.toLocaleString("en-US")}
              </span>
            </p>
            <ul className="mt-2 divide-y divide-line rounded-lg border border-line">
              {report.tokens.map((t) => (
                <li key={t.token} className="flex flex-wrap justify-between gap-2 px-3 py-2">
                  <span className="font-semibold">{t.symbol}</span>
                  <span className="num">
                    owed {money(t.held, 7)}, held {money(t.balance, 7)}
                  </span>
                </li>
              ))}
            </ul>
            {[...report.invoices.map((i) => ({ at: `Invoice #${i.id}`, problems: i.problems })), ...report.tokens.map((t) => ({ at: t.symbol, problems: t.problems }))]
              .flatMap((x) => x.problems.map((p) => `${x.at}: ${p}`))
              .map((line) => (
                <p key={line} className="mt-1 text-brick">
                  {line}
                </p>
              ))}
          </div>
        )}
        <p className="text-ink-faint">
          The same check without this website: <span className="mono break-anywhere text-[12px]">pnpm paidmark audit</span>
        </p>
        <ErrorNote error={error} />
      </div>
    </Card>
  );
}
