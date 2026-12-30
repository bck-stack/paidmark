import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { PARCEL_FREE_SAMPLES, type PictureGrid } from "@paidmark/sdk/browser";
import { ApiError, api, openClientInvoice, type InvoiceDetail, type LockedDeposit, type PrepareInfo, type ReadyInvoice, type ReadyKind } from "./api";
import { DeliveredWork } from "./components/DeliveredWork";
import { Brand, HeaderBar, ModeToggle, PAGE_PAD } from "./components/Header";
import { LockedPicture } from "./components/SamplePicker";
import { Button, ErrorNote, TxLink } from "./components/ui";
import { useAmount, useMode, withMode } from "./mode";
import { awarded, newConfirmation, useOpening } from "./opening";
import { signPrepared } from "./signer";
import { createBiometricPasskey, createInstantPasskey, isBrowserPasskeyAvailable, loadWallet, saveWallet, toMeta, type WalletRecord } from "./wallet";

const LOAN: Record<ReadyKind, string> = { sound: "paidmark.readyInvoice", spoiled: "paidmark.brokenInvoice" };
/** The server keeps a prepared request for five minutes. */
const PREPARED_FOR_MS = 4 * 60_000;
/** How often a page without work asks for the next one. */
const ASK_AGAIN_MS = 10_000;
const passes = (e: unknown) => !(e instanceof ApiError) || e.status === 429 || e.status >= 500;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The invoice this tab was given, so that a reload shows the same one. */
function keptLoan(kind: ReadyKind): ReadyInvoice | null {
  try {
    return JSON.parse(sessionStorage.getItem(LOAN[kind]) ?? "null") as ReadyInvoice | null;
  } catch {
    return null;
  }
}

function keepLoan(kind: ReadyKind, loan: ReadyInvoice | null): void {
  try {
    if (loan) sessionStorage.setItem(LOAN[kind], JSON.stringify(loan));
    else sessionStorage.removeItem(LOAN[kind]);
  } catch {
    // Without storage a reload brings another invoice.
  }
}

/** Seconds since `from`, while something runs. */
function useSeconds(from: number | null): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (from === null) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [from]);
  return from === null ? 0 : Math.max(0, Math.round((now - from) / 1000));
}

/** The demo studio's brand sheet as it looks before anything is lent: the same picture, the same squares. */
const WORK_GRID: PictureGrid = { cols: 8, rows: 5, width: 1600, height: 1000 };

/**
 * Finished work that waits for its client. The invoice was paid and delivered
 * before the visitor came. The first touch puts their passkey on the paying
 * account in place of the first key, the second one approves. Then their
 * device opens the file, checks every piece and lets the money go, or proves
 * the broken piece and gets it back.
 *
 * `front` is the first page of the site: it borrows an invoice only when the
 * visitor touches the work. `/?view=work` borrows one at once, and
 * `&studio=dishonest` one whose file is broken.
 */
export function WorkView({ onWallet, front = false, below }: { onWallet: (rec: WalletRecord) => void; front?: boolean; below?: ReactNode }) {
  const { mode, copy } = useMode();
  const money = useAmount();
  const kind: ReadyKind = new URLSearchParams(window.location.search).get("studio") === "dishonest" ? "spoiled" : "sound";
  const cheats = kind === "spoiled";
  const [loan, setLoan] = useState<ReadyInvoice | null>(null);
  const [none, setNone] = useState(false);
  const [detail, setDetail] = useState<InvoiceDetail | null>(null);
  const [biometric, setBiometric] = useState<boolean | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [since, setSince] = useState<number | null>(null);
  const [took, setTook] = useState<number | null>(null);
  const [txs, setTxs] = useState<{ key?: string; approval?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState(false);
  // Squares tapped before the invoice of this visit was there.
  const [first, setFirst] = useState<number[]>([]);
  const alive = useRef(true);
  const borrowing = useRef<Promise<ReadyInvoice> | null>(null);
  const waited = useRef(false);
  const mine = useRef<{ rec: WalletRecord; handed: Promise<string> } | null>(null);
  const prepared = useRef<{ at: number; info: Promise<PrepareInfo> } | null>(null);
  const seconds = useSeconds(since);
  const opening = useOpening(loan?.invoiceId ?? 0, 0);

  const prepare = useCallback((id: number): Promise<PrepareInfo> => {
    const p = prepared.current;
    if (p && Date.now() - p.at < PREPARED_FOR_MS) return p.info;
    const info = newConfirmation(id, 0).then((hash) => api.releasePrepare(id, 0, hash));
    prepared.current = { at: Date.now(), info };
    info.catch(() => (prepared.current = null));
    return info;
  }, []);

  const read = useCallback(async (id: number) => {
    const d = await api.invoice(id);
    setDetail(d);
    return d;
  }, []);

  /** The invoice of this visit. When all are with other visitors it keeps asking until one is back. */
  const borrow = useCallback((): Promise<ReadyInvoice> => {
    borrowing.current ??= (async () => {
      let got = keptLoan(kind);
      while (!got) {
        // A busy moment or a lost connection is no answer; the page asks again like after "none is free".
        got = alive.current ? await api.readyLend(location.hostname, kind).then((r) => r.ready, (e: unknown) => (passes(e) ? null : Promise.reject(e))) : null;
        setNone(!got);
        if (!got) {
          waited.current = true;
          await new Promise((r) => setTimeout(r, ASK_AGAIN_MS));
        }
      }
      const { invoice, milestoneReview } = await read(got.invoiceId);
      if (invoice.status === "Refunded") {
        // The visit before proved this one broken; its file is gone from the ledger.
        keepLoan(kind, null);
        setDetail(null);
        borrowing.current = null;
        return borrow();
      }
      keepLoan(kind, got);
      setLoan(got);
      const review = milestoneReview?.[0];
      if (review && !review.released && !awarded(review)) void prepare(got.invoiceId).catch(() => undefined);
      return got;
    })();
    borrowing.current.catch((e: unknown) => {
      borrowing.current = null;
      setError(errText(e));
    });
    return borrowing.current;
  }, [kind, prepare, read]);

  useEffect(() => {
    alive.current = true;
    void isBrowserPasskeyAvailable().then((ok) => alive.current && setBiometric(ok));
    if (!front || keptLoan(kind)) void borrow().catch(() => undefined);
    return () => void (alive.current = false);
  }, [borrow, front, kind]);

  /** On a phone the button is below the picture, so the page goes back up to the work it just opened. */
  const headline = useRef<HTMLHeadingElement>(null);
  const found = opening?.step === "open" || opening?.step === "broken";
  useEffect(() => {
    if (!found || since === null) return;
    setTook(Math.round((Date.now() - since) / 1000));
    setSince(null);
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    headline.current?.scrollIntoView?.({ behavior: calm ? "auto" : "smooth", block: "start" });
  }, [found, since]);

  const review = detail?.milestoneReview?.[0] ?? null;
  const approved = !!review?.released || awarded(review) || !!opening;
  const broken = opening?.step === "broken";
  /** The ledger has it, not only this device. */
  const returned = opening?.money === "returned";
  const paid = !!review?.released || opening?.money === "paid";
  const amount = detail ? `${money(detail.invoice.funded_amount)} ${detail.invoice.pay_symbol}` : null;

  /** The visitor's key, and the transaction that gives it the account. */
  const myKey = async (l: ReadyInvoice) => {
    if (mine.current) return mine.current;
    const known = await loadWallet();
    // A key of an earlier visit serves for this account too, then one touch is enough.
    const usable = known && known.meta.rpId === location.hostname && (known.meta.kind === "browser" ? biometric : !!known.privateKey) ? known : null;
    let rec: WalletRecord;
    if (usable) rec = usable;
    else {
      setStep(biometric ? "Your device makes your key" : "Making your key");
      const pk = biometric ? await createBiometricPasskey() : await createInstantPasskey();
      rec = { meta: toMeta(pk, l.account), privateKey: pk.privateKey };
    }
    const handed = api.readyTake(l.invoiceId, { ticket: l.ticket, credentialIdHex: rec.meta.credentialIdHex, publicKeyHex65: rec.meta.publicKeyHex }).then(async ({ txHash }) => {
      setTxs((t) => ({ ...t, key: txHash }));
      if (!usable) {
        await saveWallet(rec);
        onWallet(rec);
      }
      return txHash;
    });
    handed.catch(() => (mine.current = null));
    mine.current = { rec, handed };
    return mine.current;
  };

  const approve = async () => {
    setError(null);
    setAgain(false);
    try {
      setStep("Bringing the invoice");
      waited.current = false;
      const l = await borrow();
      // The work came late, after a wait on a page that said so. Then the visitor looks at it first.
      if (waited.current) return;
      const { rec, handed } = await myKey(l);
      setStep(rec.meta.kind === "browser" ? "Confirm on your device" : "Signing");
      let signed;
      try {
        signed = await signPrepared(await prepare(l.invoiceId), rec);
      } catch (e) {
        // Some browsers want a new press before they ask the device a second time.
        if (e instanceof DOMException && e.name === "NotAllowedError") return setAgain(true);
        throw e;
      }
      setSince(Date.now());
      setStep("The account becomes yours");
      await handed;
      setStep("Sending your approval");
      const { txHash } = await api.releaseSubmit(l.invoiceId, signed);
      setTxs((t) => ({ ...t, approval: txHash }));
      for (let tries = 10; tries > 0; tries--) {
        const r = (await read(l.invoiceId)).milestoneReview?.[0];
        if (r && (r.released || awarded(r))) break;
        await new Promise((next) => setTimeout(next, 1_000));
      }
    } catch (e) {
      prepared.current = null;
      setSince(null);
      if (e instanceof ApiError && (e.code === "NotYours" || e.code === "AlreadyTaken")) {
        keepLoan(kind, null);
        setError("This invoice went to somebody else in the meantime. Reload the page for another one.");
      } else if (e instanceof DOMException && e.name === "NotAllowedError") setError("Your device did not confirm. Nothing was sent; press the button again.");
      else setError(errText(e));
    } finally {
      setStep(null);
    }
  };

  const onMoney = useCallback(() => {
    if (loan) void read(loan.invoiceId).catch(() => undefined);
  }, [loan, read]);

  const another = () => {
    keepLoan(kind, null);
    window.location.reload();
  };

  const [title, text] = returned
    ? ["The file was broken. Your money is back.", "One piece was not what the studio had put on the ledger. Your device sent that piece to the contract, the contract opened it itself and paid you back. You did not have to convince anybody."]
    : broken
      ? ["The file is broken. The proof is on its way.", "One piece is not what the studio had put on the ledger. Your device sends that piece to the contract, which opens it itself and pays you back."]
      : opening?.step === "open"
      ? ["The file is open.", "Your device checked every piece and told the contract, which pays the studio. Had one piece been wrong, the money would have come back to you."]
      : review?.released
        ? ["Opening your file.", "The payment went through. Your device is opening and checking the locked pieces now."]
      : approved
        ? ["Approved. The file opens now.", "The money is set aside and the key is on its way. Your device checks every piece of the file before the studio is paid."]
        : none
          ? cheats
            ? ["The dishonest studio is still at work.", "Its broken file appears here by itself, usually within a minute."]
            : ["The studio is finishing your logo.", "You are the client. The work appears here by itself, usually within a minute."]
          : cheats
            ? ["This studio cheats. Approve its file.", "You are the client again. The samples are fine, but one piece of the finished file is rubbish. The studio kept the key to itself, so no server can warn you."]
            : front
              ? [copy.heroTitle, copy.heroSubtitle]
              : ["Your logo is finished. It opens when you approve.", "You are the client. Your money already waits in the contract, and the studio has delivered. Look first, then decide."];

  const tapFirst = (n: number) => {
    setFirst((f) => (f.includes(n) || f.length === PARCEL_FREE_SAMPLES ? f : [...f, n]));
    void borrow().catch(() => setFirst([]));
  };
  const borrowed = !!loan && !!detail && (!!review?.file_hash || !!opening);

  const lockedWork = (
    <div className="rounded-lg border border-line bg-white p-3" data-testid="work-waiting">
      <p className="mb-2 text-[13px]">
        The finished work is here, locked. <strong>Tap any {PARCEL_FREE_SAMPLES} squares</strong> to see them as they are.
      </p>
      <LockedPicture grid={WORK_GRID} preview="/work-locked.jpg" label="the work" index={0} stateOf={(n) => (first.includes(n) ? "busy" : first.length < PARCEL_FREE_SAMPLES ? "free" : "shut")} onTap={tapFirst} />
    </div>
  );
  return (
    <div className="min-h-screen">
      <HeaderBar width="max-w-[1080px]" brand={<Brand size={28} href={front ? undefined : withMode("/", mode)} />} aside={front ? <ModeToggle /> : undefined}>
        <nav className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] font-semibold text-ink-soft" aria-label="Main">
          <a href={withMode("/?tab=invoice", mode)} className="hover:text-ink" data-testid="menu-studio">
            For studios
          </a>
          <a href={withMode("/?view=check", mode)} className="hover:text-ink" data-testid="menu-check">
            Check it yourself
          </a>
          <span className="whitespace-nowrap rounded-full border border-line px-2.5 py-1 text-[12px] font-normal">Test money only</span>
        </nav>
      </HeaderBar>
      <main className={`mx-auto max-w-[1080px] ${PAGE_PAD} pt-6 pb-16 sm:pt-10`} data-testid="work-view" data-tg-hero>
        <h1 ref={headline} className="scroll-mt-20 text-[30px] leading-[1.1] font-bold tracking-tight text-balance text-ink sm:text-[44px]" data-testid="hero-title">
          {title}
        </h1>
        <p className="mt-3 max-w-[680px] text-[16px] leading-relaxed text-ink-soft sm:text-[17px]" data-testid="hero-subtitle">
          {text === copy.heroSubtitle ? (
            <>
              <span className="sm:hidden">{copy.heroShort}</span>
              <span className="hidden sm:inline">{text}</span>
            </>
          ) : (
            text
          )}
        </p>

        {none ? (
          !cheats && <NoInvoice />
        ) : (
          <div className="mt-5 grid items-start gap-4 sm:mt-6 sm:gap-6 lg:grid-cols-[minmax(0,7fr)_minmax(0,4fr)]">
            <div className="min-w-0">
              {borrowed && detail ? (
                <DeliveredWork id={loan.invoiceId} index={0} label={detail.invoice.milestones[0]?.label ?? "the work"} symbol={detail.invoice.pay_symbol} review={review!} firstSample={first} waiting={lockedWork} onMoney={onMoney} />
              ) : (
                !error && lockedWork
              )}
            </div>
            <aside className="min-w-0 rounded-2xl border border-line bg-white p-4 sm:p-5" data-testid="work-action">
              <p className="text-[13px] text-ink-faint">{loan ? `Invoice #${loan.invoiceId}` : "Brand sheet, final files"}</p>
              <p className="num mt-1 text-[34px] leading-none font-bold tracking-tight">2.00 EUR</p>
              <p className="num mt-1.5 min-h-5 text-[13px] text-ink-soft" data-testid="work-money">
                {!amount ? "waits in the contract" : returned ? `${amount} came back to your account` : paid ? `${amount} went to the studio` : approved ? `${amount} set aside until your device has checked the file` : `${amount} wait in the contract`}
              </p>

              {!approved && (
                <>
                  <Button variant="cobalt" className="mt-3 w-full rounded-xl py-3.5 text-[16px] sm:mt-5" onClick={() => void approve()} busy={step !== null} disabled={biometric === null || step !== null} testId="work-approve">
                    {step ? `${step}${since ? `, ${seconds} s` : ""}` : again ? "Once more: approve and open it" : biometric ? "Press your finger, the work is yours" : "Approve, and the work is yours"}
                  </Button>
                  <p className="mt-2 text-[12px] leading-relaxed text-ink-faint">
                    {again
                      ? "Your key is ready. This press approves the work with it."
                      : biometric
                        ? "Your device asks once to make a key and once to approve. No app, no wallet, no fee."
                        : "This browser makes a key for you and signs with it. No app, no wallet, no fee."}
                  </p>
                </>
              )}
              {approved && since !== null && <p className="mt-4 text-[15px] font-semibold text-cobalt" aria-live="polite">{seconds} seconds since your approval</p>}
              {took !== null && (
                <p className={`mt-4 text-[15px] font-semibold ${broken ? "text-brick" : "text-forest"}`} data-testid="work-took">
                  {took} seconds from your approval to {broken ? "the broken piece" : "the open file"}.
                </p>
              )}
              <ErrorNote error={error} />
              {(txs.key || txs.approval) && (
                <ul className="mt-4 space-y-2 border-t border-line pt-4 text-[13px]" data-testid="work-ledger">
                  {[
                    [txs.key, "Your key took over the paying account"],
                    [txs.approval, "You approved, and the money was set aside"],
                    [opening?.txHash, broken ? "Your proof was right, and the money came back" : "Your device confirmed the file, and the studio was paid"],
                  ].map(
                    ([hash, what]) =>
                      hash && (
                        <li key={what}>
                          <span className="block text-ink-soft">{what}</span>
                          <TxLink hash={hash} />
                        </li>
                      ),
                  )}
                </ul>
              )}
              {(paid || returned) && loan && (
                <p className="mt-4 text-[13px]">
                  <a href={withMode(`/?receipt=${loan.invoiceId}`, mode)} className="font-semibold text-cobalt hover:underline">
                    See the receipt
                  </a>
                  <button type="button" onClick={another} className="ml-4 font-semibold text-cobalt hover:underline">
                    Try another one
                  </button>
                </p>
              )}
              {!approved && (
                <p className="mt-4 border-t border-line pt-4 text-[12px] leading-relaxed text-ink-faint">
                  For this page the invoice was paid in advance with test money. The account that paid it becomes yours with the first press, and after that nobody else can approve.
                </p>
              )}
            </aside>
          </div>
        )}
        {(front || paid || none) && !cheats && <DishonestStudio />}
        {(front || paid || returned || none) && <WrongPayment />}
        {below}
      </main>
    </div>
  );
}

/** The same scene with a studio that delivers a broken file. */
function DishonestStudio() {
  const { mode } = useMode();
  return (
    <section className="mt-10 rounded-2xl border border-line bg-white p-5 sm:p-7" data-testid="dishonest-studio">
      <h2 className="text-[22px] leading-tight font-bold tracking-tight sm:text-[26px]">Now approve a file that is broken.</h2>
      <p className="mt-2 max-w-[640px] text-[15px] leading-relaxed text-ink-soft">
        This studio shows real samples and locks a file with one bad piece in it. Your device finds the piece, the contract sees it for itself, and your money comes back without an arbiter.
      </p>
      <a href={withMode("/?view=work&studio=dishonest", mode)} className="mt-5 inline-block rounded-xl border border-cobalt bg-cobalt px-5 py-3 text-[15px] font-semibold text-white hover:bg-blue-800" data-testid="dishonest-open">
        Be the client of a dishonest studio
      </a>
    </section>
  );
}

/** Every prepared invoice is with another visitor. The page waits for the next one; meanwhile a new one can start from zero. */
function NoInvoice() {
  const { mode } = useMode();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const rec = await loadWallet();
      window.location.assign(withMode(`/?invoice=${await openClientInvoice(rec?.meta.accountAddress ?? null)}`, mode));
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  return (
    <div className="mt-6 max-w-[560px] rounded-2xl border border-line bg-white p-5" data-testid="work-none">
      <p className="text-[15px]">You do not have to wait: start from the beginning, pay a new invoice, and the studio delivers a few seconds later.</p>
      <Button variant="cobalt" className="mt-4" onClick={() => void start()} busy={busy} testId="work-start">
        Start with a new invoice
      </Button>
      <ErrorNote error={error} />
    </div>
  );
}

/** A payment from an ordinary wallet, half a unit too high. The transaction that pays the invoice returns the rest. */
export function WrongPayment() {
  const { mode } = useMode();
  const money = useAmount();
  const [invoice, setInvoice] = useState<Promise<number> | null>(null);
  const [since, setSince] = useState<number | null>(null);
  const [done, setDone] = useState<(LockedDeposit & { id: number }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seconds = useSeconds(since);

  const pay = async () => {
    setSince(Date.now());
    setError(null);
    try {
      const made = invoice ?? openClientInvoice(null);
      setInvoice(made);
      const id = await made;
      setDone({ ...(await api.fundFromBox(id, { mode: "demo-wallet", pay: "USDC", tooMuch: true })), id });
    } catch (e) {
      setInvoice(null);
      setError(errText(e));
    } finally {
      setSince(null);
    }
  };

  const sent = done?.transfer ? money(done.transfer.amountStroops) : null;
  const back = done?.returned ? money(done.returned.amountStroops) : null;
  return (
    <section className="mt-10 rounded-2xl border border-line bg-white p-5 sm:p-7" data-testid="wrong-payment">
      <h2 className="text-[22px] leading-tight font-bold tracking-tight sm:text-[26px]">Now pay one wrong on purpose.</h2>
      <p className="mt-2 max-w-[640px] text-[15px] leading-relaxed text-ink-soft">
        A client types the amount by hand and sends 0.50 too much from an ordinary wallet, without a memo. With a bank transfer somebody has to notice it and send it back.
      </p>
      {done ? (
        <div className="mt-5 max-w-[560px] text-[15px]" data-testid="wrong-payment-result">
          <dl className="num space-y-1.5">
            <div className="flex justify-between gap-4">
              <dt>The wallet sent</dt>
              <dd className="font-semibold">{sent} USDC</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt>The invoice took</dt>
              <dd className="font-semibold">{money(done.fundedStroops)} USDC</dd>
            </div>
            <div className="flex justify-between gap-4 border-t border-line pt-1.5 text-forest">
              <dt className="font-semibold">Back in the wallet</dt>
              <dd className="font-bold">{back ? `${back} USDC` : "waiting, see the invoice"}</dd>
            </div>
          </dl>
          {back && <p className="mt-3 text-[14px] text-ink-soft">Two transactions: the plain transfer of the wallet, and the one that paid the invoice and returned the rest. Nobody had to notice it.</p>}
          <p className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
            <TxLink hash={done.txHash} label="See it on the ledger" />
            <a href={withMode(`/?invoice=${done.id}`, mode)} className="font-semibold text-cobalt hover:underline">
              Open invoice #{done.id}
            </a>
          </p>
        </div>
      ) : (
        <Button variant="cobalt" className="mt-5 rounded-xl px-5 py-3 text-[15px]" onClick={() => void pay()} busy={since !== null} testId="wrong-payment-send">
          {since !== null ? `Paying wrong, ${seconds} s` : "Send 0.50 too much"}
        </Button>
      )}
      <ErrorNote error={error} />
    </section>
  );
}
