import { useEffect, useState } from "react";
import { hexToBytes } from "@paidmark/sdk/browser";
import { purposeHash, samePurpose } from "@paidmark/sdk/income";
import { api, explorerContract, type IncomeStatement } from "./api";
import { PageShell } from "./components/Header";
import { ErrorNote } from "./components/ui";
import { day, purposeOf, sentence } from "./income/words";
import { useMode, withMode } from "./mode";

/** `/?view=proof&id=<n>#for=<words>`: what the landlord or the bank opens. */
export function ProofView({ id }: { id: number | null }) {
  const { mode } = useMode();
  const [statement, setStatement] = useState<IncomeStatement | null>(null);
  const [made, setMade] = useState<"for-this" | "for-other" | "not-said" | null>(null);
  const [error, setError] = useState<string | null>(id === null ? "This link is not complete. Ask for a new one." : null);
  const [hash, setHash] = useState(() => window.location.hash);
  const purpose = purposeOf(hash);

  useEffect(() => {
    const sync = () => setHash(window.location.hash);
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  useEffect(() => {
    document.title = "Income proof | Paidmark";
    if (id === null) return;
    let live = true;
    void Promise.all([api.incomeStatement(id), purpose ? purposeHash(purpose) : null]).then(
      ([s, digest]) => {
        if (!live) return;
        setMade(digest === null ? "not-said" : samePurpose(digest, hexToBytes(s.purposeHex)) ? "for-this" : "for-other");
        setStatement(s);
      },
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [id, purpose]);

  if (!statement) {
    return (
      <PageShell>
        <div data-testid="proof-view">{error ? <ErrorNote error={error} /> : <p className="text-[15px] text-ink-faint">Reading the ledger...</p>}</div>
      </PageShell>
    );
  }
  const good = made === "for-this";
  return (
    <PageShell>
      <div data-testid="proof-view">
        <section className={`rounded-2xl border p-6 sm:p-8 ${good ? "border-forest/30 bg-forest-wash" : "border-ochre/40 bg-ochre-wash"}`}>
          <h1 className="text-[30px] leading-[1.15] font-bold tracking-tight text-balance sm:text-[40px]" data-testid="proof-sentence">
            {sentence(statement)}
          </h1>
          <p className="mt-4 text-[16px] leading-relaxed text-ink-soft">A contract on Stellar checked this on {day(statement.provedAt)}. The person who made the proof chose not to show who paid.</p>
          <div className="mt-5 border-t border-ink/10 pt-4 text-[15px]" data-testid="proof-purpose">
            {good && (
              <>
                <p className="font-semibold break-anywhere">For: {purpose}</p>
                <p className="mt-1 text-[14px] text-ink-soft">These words belong to the proof. With other words this page would say so.</p>
              </>
            )}
            {made === "for-other" && (
              <>
                <p className="font-semibold text-brick">This proof was made for somebody else.</p>
                <p className="mt-1 text-[14px] break-anywhere text-ink-soft">The link says "{purpose}", but the proof on the ledger belongs to other words.</p>
              </>
            )}
            {made === "not-said" && (
              <>
                <p className="font-semibold">The link does not say who the proof is for.</p>
                <p className="mt-1 text-[14px] text-ink-soft">Part of it is missing. Ask for the complete link before you rely on it.</p>
              </>
            )}
          </div>
        </section>

        <div className="mt-8 grid gap-6 text-[15px] leading-relaxed text-ink-soft sm:grid-cols-2">
          <section>
            <h2 className="font-semibold text-ink">What you can rely on</h2>
            <p className="mt-1.5">The amount adds up from invoices that were paid through Paidmark's contract. The contract read them itself, each one once. A payment from the account that was paid does not count.</p>
          </section>
          <section>
            <h2 className="font-semibold text-ink">What it does not tell you</h2>
            <p className="mt-1.5">Who the clients are, and whether one of them is a friend or the person's own second account. The contract counts accounts, not people. A name counts only if the words above contain it. The dollars on this site are test money.</p>
          </section>
        </div>
        <p className="mt-8 border-t border-line pt-4 text-[14px] text-ink-soft">
          Statement {statement.id} of{" "}
          <a className="font-semibold text-cobalt hover:underline" href={explorerContract(statement.contractId)} target="_blank" rel="noreferrer">
            this contract
          </a>
          .{" "}
          <a className="font-semibold text-cobalt hover:underline" href={withMode("/?view=income", mode)}>
            Prove your own income
          </a>
        </p>
      </div>
    </PageShell>
  );
}
