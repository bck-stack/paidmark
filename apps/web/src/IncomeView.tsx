import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bytesToHex } from "@paidmark/sdk/browser";
import { DEMO_INCOME_SECRET, incomeInputs, incomeNullifier, incomeOwner, incomeSince, payersSince, purposeHash, type IncomeOpening } from "@paidmark/sdk/income";
import { ApiError, api, type IncomeAccount, type IncomeStatement } from "./api";
import { PageShell } from "./components/Header";
import { Qr } from "./components/Qr";
import { Button, CopyButton, ErrorNote, Segmented, TxLink, inputClass } from "./components/ui";
import { loadProver, preloadProver, proveIncome } from "./income/prove";
import { ensureIncomeSecret, keepIncomeSecret, loadIncomeSecret, parseSecretFile, secretFileText } from "./income/secret";
import { dollars, monthsAgo, parseDollars, proofLink, roundBelow, sentence } from "./income/words";
import { download } from "./receipts";
import { signPrepared } from "./signer";
import type { WalletRecord } from "./wallet";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const SPANS = [
  { value: "1", label: "1 month" },
  { value: "3", label: "3 months" },
  { value: "12", label: "12 months" },
] as const;
type Span = (typeof SPANS)[number]["value"];

interface Made extends IncomeStatement {
  txHash: string;
  link: string;
  /** Kept for the attempt to claim more with it. */
  proof: { a: string; b: string; c: string };
  root: string;
  nullifier: string;
}

const STEPS = ["Load the prover", "Make the proof in this browser", "The contract checks it"] as const;

/** `/?view=income`: one sentence about an income, checked by a contract, without the clients behind it. */
export function IncomeView({ wallet }: { wallet: WalletRecord | null }) {
  const account = wallet?.meta.accountAddress ?? null;
  const [mine, setMine] = useState<IncomeAccount | null>(null);
  const [secret, setSecret] = useState<bigint | null>(null);
  const [opening, setOpening] = useState<IncomeOpening | null>(null);
  const [span, setSpan] = useState<Span>("3");
  const [amount, setAmount] = useState<string | null>(null);
  /** Null: as many as there are. */
  const [payers, setPayers] = useState<number | null>(null);
  const [purpose, setPurpose] = useState("");
  const [at, setAt] = useState(-1);
  const [part, setPart] = useState(0);
  const [sinceStep, setSinceStep] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [earners, setEarners] = useState<number | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [made, setMade] = useState<Made | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Without an income of their own a visitor tries the page with the sample studio's.
  const own = !!mine && (mine.owner !== null || mine.countable.length > 0);
  const lost = own && mine?.owner !== null && secret === null;

  useEffect(() => {
    document.title = "Prove your income | Paidmark";
    api.incomeEarners().then(setEarners, () => undefined);
    // After the page itself has loaded.
    const t = setTimeout(preloadProver, 1_500);
    return () => clearTimeout(t);
  }, []);

  const read = useCallback(async () => {
    try {
      const [info, kept] = account ? await Promise.all([api.incomeAccount(account), loadIncomeSecret(account)]) : [null, null];
      setMine(info);
      setSecret(kept);
      const ownIncome = !!info && (info.owner !== null || info.countable.length > 0);
      if (ownIncome && (info.owner === null || kept === null)) return setOpening(null);
      setOpening(await api.incomeOpening(ownIncome ? info.owner! : String(incomeOwner(DEMO_INCOME_SECRET))));
    } catch (e) {
      setError(errText(e));
    }
  }, [account]);
  useEffect(() => void read(), [read]);

  const since = useMemo(() => monthsAgo(Number(span)), [span]);
  const sum = opening ? incomeSince(opening.payments, BigInt(since)) : 0n;
  const allPayers = opening ? payersSince(opening.payments, BigInt(since)) : 0;
  const minPayers = Math.max(1, Math.min(payers ?? allPayers, allPayers));
  const suggested = roundBelow(sum);
  const text = amount ?? (suggested > 0n ? dollars(suggested).slice(1) : "");
  const min = parseDollars(text);
  const enough = min !== null && min <= sum;
  const ready = !!opening && enough && purpose.trim().length > 0;

  const count = async () => {
    if (!wallet || !account || !mine) return;
    setError(null);
    setStep("Preparing");
    try {
      const s = await ensureIncomeSecret(account);
      const prep = await api.incomeCount(account, String(incomeOwner(s)), mine.countable.map((c) => c.invoiceId));
      setStep("Confirm on your device");
      const signed = await signPrepared(prep, wallet);
      setStep("Writing it to the ledger");
      await api.incomeSubmit(signed);
      await read();
    } catch (e) {
      setError(e instanceof DOMException && e.name === "NotAllowedError" ? "Your device did not confirm. Nothing was sent." : errText(e));
    } finally {
      setStep(null);
    }
  };

  useEffect(() => {
    if (sinceStep === null) {
      setElapsed(0);
      return;
    }
    setElapsed(0);
    const t = setInterval(() => setElapsed(Math.max(0, Math.round((Date.now() - sinceStep) / 1000))), 250);
    return () => clearInterval(t);
  }, [sinceStep]);

  const make = async () => {
    if (!opening || min === null) return;
    setError(null);
    setMade(null);
    try {
      setStep("Loading the prover");
      setAt(0);
      setSinceStep(Date.now());
      await loadProver(setPart);
      setStep("Making the proof in this browser");
      setAt(1);
      setSinceStep(Date.now());
      const hash = await purposeHash(purpose);
      const key = own ? secret! : DEMO_INCOME_SECRET;
      const claim = { minUsdE7: min, since: BigInt(since), minPayers, purpose: hash };
      const inputs = incomeInputs(key, opening, claim);
      const proof = await proveIncome(inputs);
      setStep("Checking the proof on Stellar");
      setAt(2);
      setSinceStep(Date.now());
      const root = String(opening.root);
      const nullifier = String(incomeNullifier(key, claim));
      const s = await api.incomeProve({ minUsdE7: String(min), since, minPayers, purposeHex: bytesToHex(hash), nullifier, root, proof });
      setMade({ ...s, proof, root, nullifier, link: proofLink(location.origin, s.id, purpose.trim()) });
    } catch (e) {
      // Others counted a payment while the page was open for more than a day.
      if (e instanceof ApiError && e.code === "UnknownRoot") void read();
      setError(errText(e));
    } finally {
      setStep(null);
      setAt(-1);
      setSinceStep(null);
    }
  };

  const openFile = async (file: File | undefined) => {
    if (!file || !account || !mine?.owner) return;
    setError(null);
    try {
      const s = parseSecretFile(await file.text(), account);
      if (String(incomeOwner(s)) !== mine.owner) throw new Error("This file does not open the income of this account.");
      await keepIncomeSecret(account, s);
      await read();
    } catch (e) {
      setError(errText(e));
    }
  };

  const uncounted = mine?.countable.reduce((s, c) => s + BigInt(c.usdE7), 0n) ?? 0n;

  return (
    <PageShell wide>
      <div data-testid="income-view">
        <h1 className="max-w-[820px] text-[30px] leading-[1.1] font-bold tracking-tight text-balance sm:text-[44px]">Show what you earned, not who paid you.</h1>
        <p className="mt-3 max-w-[640px] text-[16px] leading-relaxed text-ink-soft sm:text-[17px]">
          A landlord or a bank asks for your income. Instead of your invoices they get one sentence, and a contract on Stellar has checked that it is true.
        </p>

        <div className="mt-7 grid items-start gap-6 lg:grid-cols-[minmax(0,6fr)_minmax(0,5fr)]">
          <section className="min-w-0 space-y-5 rounded-2xl border border-line bg-white p-5 sm:p-6">
            {own && mine!.countable.length > 0 && (
              <div className="rounded-xl border border-ochre/30 bg-ochre-wash p-4" data-testid="income-count">
                <p className="text-[15px] font-semibold">
                  {mine!.countable.length === 1 ? "One paid invoice is" : `${mine!.countable.length} paid invoices are`} not counted yet: {dollars(uncounted)}
                </p>
                <p className="mt-1 text-[13px] leading-relaxed text-ink-soft">Your signature adds them to your income on the ledger. That step is public; the proof you make afterwards cannot be traced back to it.</p>
                <Button className="mt-3" onClick={() => void count()} busy={step !== null} disabled={lost} testId="income-count-button">
                  Count them
                </Button>
              </div>
            )}
            {!own && (
              <p className="text-[14px] leading-relaxed text-ink-soft" data-testid="income-sample">
                Nobody has paid you through Paidmark in this browser yet, so this page uses the income of the sample studio. The rest is real: your browser makes the proof and the contract checks it.
              </p>
            )}
            {lost ? (
              <div data-testid="income-lost">
                <p className="text-[15px] font-semibold">The secret of this income is not in this browser.</p>
                <p className="mt-1 text-[13px] leading-relaxed text-ink-soft">Open the file you saved when you counted your first invoice.</p>
                <input type="file" accept="application/json" className="mt-3 block w-full text-[13px]" onChange={(e) => void openFile(e.target.files?.[0])} data-testid="income-file" />
              </div>
            ) : (
              <>
                <div>
                  <span className="mb-1.5 block text-[14px] font-semibold">I was paid at least</span>
                  <div className="relative max-w-[240px]">
                    <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-[22px] font-bold text-ink-faint">$</span>
                    <input className={`${inputClass} pl-8 text-[22px] font-bold`} inputMode="decimal" aria-label="Amount in dollars" value={text} onChange={(e) => setAmount(e.target.value)} data-testid="income-amount" />
                  </div>
                  <p className={`mt-1.5 text-[13px] ${amount !== null && !enough ? "text-brick" : "text-ink-faint"}`} data-testid="income-sum">
                    {opening ? (sum > 0n ? `Only you see this: ${dollars(sum)} in this time.` : "No payment in this time. Choose a longer one.") : own ? "Count your invoices first." : "Reading the ledger..."}
                  </p>
                </div>
                <div>
                  <span className="mb-1.5 block text-[14px] font-semibold">in the last</span>
                  <Segmented value={span} options={[...SPANS]} onChange={setSpan} testIdPrefix="income-span" />
                </div>
                {allPayers > 1 && (
                  <label className="block">
                    <span className="mb-1.5 block text-[14px] font-semibold">by at least</span>
                    <select className={`${inputClass} max-w-[240px]`} value={minPayers} onChange={(e) => setPayers(Number(e.target.value))} data-testid="income-payers">
                      {Array.from({ length: allPayers }, (_, i) => allPayers - i).map((n) => (
                        <option key={n} value={n}>
                          {n === 1 ? "do not say how many" : `${n} different accounts`}
                        </option>
                      ))}
                    </select>
                    <span className="mt-1.5 block text-[13px] text-ink-faint">Money from one account only says less than money from several.</span>
                  </label>
                )}
                <label className="block">
                  <span className="mb-1.5 block text-[14px] font-semibold">Who is it for?</span>
                  <input className={inputClass} placeholder="Flat 12, application of Ana Lopes" maxLength={120} value={purpose} onChange={(e) => setPurpose(e.target.value)} data-testid="income-purpose" />
                  <span className="mt-1.5 block text-[13px] leading-relaxed text-ink-faint">Add your name, so that nobody else can use your link. The words travel in the link only; the ledger keeps their fingerprint.</span>
                </label>
                <Button variant="cobalt" className="w-full rounded-xl py-3.5 text-[16px]" onClick={() => void make()} busy={step !== null} disabled={!ready} testId="income-make">
                  {step ?? "Make the proof"}
                </Button>
                {at >= 0 && (
                  <ol className="space-y-1.5 text-[13px]" aria-live="polite" data-testid="income-steps">
                    {STEPS.map((s, i) => (
                      <li key={s} className={i < at ? "text-forest" : i === at ? "font-semibold" : "text-ink-faint"} aria-current={i === at ? "step" : undefined}>
                        {i < at ? "✓" : `${i + 1}.`} {s}
                        {i === 0 && at === 0 && part > 0 ? `, ${Math.floor(part * 100)}%` : ""}
                        {i === at && i > 0 && elapsed > 0 ? `, ${elapsed} s` : ""}
                      </li>
                    ))}
                  </ol>
                )}
              </>
            )}
            <ErrorNote error={error} />
            {own && account && secret !== null && mine!.owner !== null && (
              <p className="border-t border-line pt-4 text-[13px] leading-relaxed text-ink-soft">
                Your proofs need a secret that only this browser has.{" "}
                <button type="button" className="font-semibold text-cobalt hover:underline" onClick={() => download(`paidmark-income-${account.slice(0, 4)}-${account.slice(-4)}.json`, "application/json", secretFileText(account, secret))} data-testid="income-save">
                  Save it as a file
                </button>
              </p>
            )}
          </section>

          <aside className="min-w-0">
            {made ? <MadeProof made={made} /> : <Preview min={enough ? min : null} since={since} minPayers={minPayers} purpose={purpose.trim()} earners={earners} />}
          </aside>
        </div>
      </div>
    </PageShell>
  );
}

function Preview({ min, since, minPayers, purpose, earners }: { min: bigint | null; since: number; minPayers: number; purpose: string; earners: number | null }) {
  return (
    <div className="rounded-2xl border border-dashed border-line p-5 sm:p-6" data-testid="income-preview">
      <p className="text-[13px] text-ink-faint">What they will read</p>
      <p className="mt-2 text-[24px] leading-snug font-bold tracking-tight text-balance">
        {min === null ? "Paid at least ..." : sentence({ minUsdE7: min, since, minPayers })}
      </p>
      <p className="mt-2 text-[14px] break-anywhere text-ink-soft">For: {purpose || "..."}</p>
      <p className="mt-5 border-t border-line pt-4 text-[14px] leading-relaxed text-ink-soft">They will not read your clients, your invoices, your account or the exact sum. The website does not learn the secret behind it either.{earners !== null && earners > 1 ? ` The proof belongs to one of ${earners} incomes counted here, and does not say which. On a test network that number is small.` : ""}</p>
    </div>
  );
}

function MadeProof({ made }: { made: Made }) {
  const card = useRef<HTMLDivElement>(null);
  // On a phone the answer stands below the button that asked for it.
  useEffect(() => card.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" }), [made.id]);
  const [tried, setTried] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const more = BigInt(made.minUsdE7) + 10_000_000n;
  const cheat = async () => {
    setBusy(true);
    try {
      const { purposeHex, since, minPayers, nullifier, proof, root } = made;
      const r = await api.incomeCheck({ minUsdE7: String(more), since, minPayers, purposeHex, nullifier, root, proof });
      setTried(r.accepted ? "The contract accepted it. That must not happen; please report it." : `Refused by the contract: ${r.reason}`);
    } catch (e) {
      setTried(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div ref={card} className="scroll-m-4 rounded-2xl border border-forest/30 bg-forest-wash p-5 sm:p-6" data-testid="income-made">
      <p className="text-[13px] font-semibold text-forest">Checked by the contract</p>
      <p className="mt-2 text-[24px] leading-snug font-bold tracking-tight text-balance">
        {sentence(made)}
      </p>
      <div className="mt-4 flex flex-wrap items-start gap-4">
        <a href={made.link} target="_blank" rel="noreferrer" className="rounded-lg border border-line bg-white p-1.5" aria-label="Open the proof">
          <Qr value={made.link} size={132} label="QR code of the proof link" />
        </a>
        <div className="flex flex-col items-start gap-2">
          <CopyButton text={made.link} label="Copy the link" testId="income-copy" />
          <a href={made.link} target="_blank" rel="noreferrer" className="text-[14px] font-semibold text-cobalt hover:underline" data-testid="income-open">
            See it as the reader does
          </a>
          <span className="text-[13px] text-ink-soft">
            On the ledger: <TxLink hash={made.txHash} />
          </span>
        </div>
      </div>
      <div className="mt-5 border-t border-forest/20 pt-4">
        <Button variant="secondary" onClick={() => void cheat()} busy={busy} testId="income-cheat">
          Use the same proof to claim {dollars(more)}
        </Button>
        {tried && (
          <p className="mt-2 text-[13px] leading-relaxed text-ink-soft" data-testid="income-cheat-answer">
            {tried}
          </p>
        )}
      </div>
    </div>
  );
}
