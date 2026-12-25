import { useCallback, useEffect, useRef, useState } from "react";
import { bytesToHex, fromE7 } from "@paidmark/sdk/browser";
import { ApiError, api, openClientInvoice, type InvoiceDetail, type LockedDeposit, type PrepareInfo, type ReadyInvoice } from "./api";
import { DeliveredWork } from "./components/DeliveredWork";
import { Brand, HeaderBar, PAGE_PAD } from "./components/Header";
import { Button, ErrorNote, TxLink } from "./components/ui";
import { useMode, withMode } from "./mode";
import { signPrepared } from "./signer";
import { createBiometricPasskey, createInstantPasskey, isBrowserPasskeyAvailable, loadWallet, saveWallet, toMeta, type WalletRecord } from "./wallet";

const LOAN = "paidmark.readyInvoice";
/** The server keeps a prepared request for five minutes. */
const PREPARED_FOR_MS = 4 * 60_000;
/** How often a page without work asks for the next one. */
const ASK_AGAIN_MS = 10_000;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The invoice this tab was given, so that a reload shows the same one. */
function keptLoan(): ReadyInvoice | null {
  try {
    return JSON.parse(sessionStorage.getItem(LOAN) ?? "null") as ReadyInvoice | null;
  } catch {
    return null;
  }
}

function keepLoan(loan: ReadyInvoice | null): void {
  try {
    if (loan) sessionStorage.setItem(LOAN, JSON.stringify(loan));
    else sessionStorage.removeItem(LOAN);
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

/**
 * `/?view=work`: finished work that waits for its client. The invoice was paid
 * and delivered before the visitor came. The first touch puts their passkey on
 * the paying account in place of the first key, the second one approves.
 */
export function WorkView({ onWallet }: { onWallet: (rec: WalletRecord) => void }) {
  const { mode } = useMode();
  const [loan, setLoan] = useState<ReadyInvoice | null>(null);
  const [none, setNone] = useState(false);
  const [detail, setDetail] = useState<InvoiceDetail | null>(null);
  const [biometric, setBiometric] = useState<boolean | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [since, setSince] = useState<number | null>(null);
  const [took, setTook] = useState<number | null>(null);
  const [txs, setTxs] = useState<{ key?: string; release?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState(false);
  const mine = useRef<{ rec: WalletRecord; handed: Promise<string> } | null>(null);
  const prepared = useRef<{ at: number; info: Promise<PrepareInfo> } | null>(null);
  const seconds = useSeconds(since);

  const prepare = useCallback((id: number): Promise<PrepareInfo> => {
    const p = prepared.current;
    if (p && Date.now() - p.at < PREPARED_FOR_MS) return p.info;
    const info = api.releasePrepare(id, 0);
    prepared.current = { at: Date.now(), info };
    info.catch(() => (prepared.current = null));
    return info;
  }, []);

  const read = useCallback(async (id: number) => {
    const d = await api.invoice(id);
    setDetail(d);
    return d;
  }, []);

  useEffect(() => {
    let live = true;
    void isBrowserPasskeyAvailable().then((ok) => live && setBiometric(ok));
    void (async () => {
      try {
        let got = keptLoan();
        while (!got) {
          got = (await api.readyLend(location.hostname)).ready;
          if (!live) return;
          setNone(!got);
          if (!got) await new Promise((r) => setTimeout(r, ASK_AGAIN_MS));
          if (!live) return;
        }
        keepLoan(got);
        setLoan(got);
        const d = await read(got.invoiceId);
        if (live && !d.milestoneReview?.[0]?.released) void prepare(got.invoiceId).catch(() => undefined);
      } catch (e) {
        if (live) setError(errText(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [prepare, read]);

  /** On a phone the button is below the picture, so the page goes back up to the work it just opened. */
  const headline = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (took === null) return;
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    headline.current?.scrollIntoView?.({ behavior: calm ? "auto" : "smooth", block: "start" });
  }, [took]);

  const review = detail?.milestoneReview?.[0] ?? null;
  const open = !!review?.released && !!review.file_key;
  const amount = detail ? `${fromE7(detail.invoice.funded_amount)} ${detail.invoice.pay_symbol}` : null;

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
    if (!loan) return;
    setError(null);
    setAgain(false);
    let sent = 0;
    try {
      const { rec, handed } = await myKey(loan);
      setStep(rec.meta.kind === "browser" ? "Confirm on your device" : "Signing");
      let signed;
      try {
        signed = await signPrepared(await prepare(loan.invoiceId), rec);
      } catch (e) {
        // Some browsers want a new press before they ask the device a second time.
        if (e instanceof DOMException && e.name === "NotAllowedError") {
          setStep(null);
          return setAgain(true);
        }
        throw e;
      }
      sent = Date.now();
      setSince(sent);
      setStep("The account becomes yours");
      await handed;
      setStep("The payment opens the file");
      const { txHash } = await api.releaseSubmit(loan.invoiceId, signed);
      setTxs((t) => ({ ...t, release: txHash }));
      let d = await read(loan.invoiceId);
      for (let tries = 5; tries > 0 && !d.milestoneReview?.[0]?.file_key; tries--) {
        await new Promise((r) => setTimeout(r, 1_000));
        d = await read(loan.invoiceId);
      }
      setTook(Math.round((Date.now() - sent) / 1000));
    } catch (e) {
      prepared.current = null;
      if (e instanceof ApiError && (e.code === "NotYours" || e.code === "AlreadyTaken")) {
        keepLoan(null);
        setError("This invoice went to somebody else in the meantime. Reload the page for another one.");
      } else if (e instanceof DOMException && e.name === "NotAllowedError") setError("Your device did not confirm. Nothing was sent; press the button again.");
      else setError(errText(e));
    } finally {
      setStep(null);
      setSince(null);
    }
  };

  const another = () => {
    keepLoan(null);
    window.location.reload();
  };

  return (
    <div className="min-h-screen">
      <HeaderBar width="max-w-[1080px]" brand={<Brand size={28} />} actionsOnPhone={false}>
        <span className="whitespace-nowrap rounded-full border border-line px-2.5 py-1 text-ink-soft">Test money only</span>
      </HeaderBar>
      <main className={`mx-auto max-w-[1080px] ${PAGE_PAD} pt-6 pb-16 sm:pt-10`} data-testid="work-view">
        <h1 ref={headline} className="scroll-mt-20 text-[30px] leading-[1.1] font-bold tracking-tight text-balance text-ink sm:text-[44px]">{open ? "Paid, and open." : none ? "The studio is finishing your logo." : "Your logo is finished. It opens when you pay the studio."}</h1>
        <p className="mt-3 max-w-[640px] text-[16px] leading-relaxed text-ink-soft sm:text-[17px]">
          {open ? "One transaction paid the studio and carried the key to your file. Neither could happen without the other." : none ? "You are the client. The work appears here by itself, usually within a minute." : "You are the client. Your money already waits in the contract, and the studio has delivered. Look first, then decide."}
        </p>

        {none ? (
          <NoInvoice />
        ) : (
          <div className="mt-6 grid items-start gap-6 lg:grid-cols-[minmax(0,7fr)_minmax(0,4fr)]">
            <div className="min-w-0">
              {loan && detail && review?.file_hash ? (
                <DeliveredWork id={loan.invoiceId} index={0} label={detail.invoice.milestones[0]?.label ?? "the work"} ledgerHash={review.file_hash} keyHash={review.key_hash ?? null} fileKey={review.file_key ?? null} released={open} />
              ) : (
                !error && <div className="aspect-[8/5] w-full animate-pulse rounded-lg border border-line bg-white" aria-label="Loading the work" />
              )}
            </div>
            <aside className="min-w-0 rounded-2xl border border-line bg-white p-5" data-testid="work-action">
              <p className="text-[13px] text-ink-faint">{loan ? `Invoice #${loan.invoiceId}` : "Invoice"}</p>
              <p className="num mt-1 text-[34px] leading-none font-bold tracking-tight">2.00 EUR</p>
              <p className="num mt-1.5 min-h-5 text-[13px] text-ink-soft">{amount && (open ? `${amount} went to the studio` : `${amount} wait in the contract`)}</p>

              {!open && (
                <>
                  <Button variant="cobalt" className="mt-5 w-full rounded-xl py-3.5 text-[16px]" onClick={() => void approve()} busy={step !== null} disabled={!detail || biometric === null || step !== null} testId="work-approve">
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
              {open && took !== null && (
                <p className="mt-4 text-[15px] font-semibold text-forest" data-testid="work-took">
                  {took} seconds from your approval to the open file.
                </p>
              )}
              <ErrorNote error={error} />
              {(txs.key || txs.release) && (
                <ul className="mt-4 space-y-2 border-t border-line pt-4 text-[13px]" data-testid="work-ledger">
                  {txs.key && (
                    <li>
                      <span className="block text-ink-soft">Your key took over the paying account</span>
                      <TxLink hash={txs.key} />
                    </li>
                  )}
                  {txs.release && (
                    <li>
                      <span className="block text-ink-soft">The studio was paid and the file key published</span>
                      <TxLink hash={txs.release} />
                    </li>
                  )}
                </ul>
              )}
              {open && loan && (
                <p className="mt-4 text-[13px]">
                  <a href={withMode(`/?receipt=${loan.invoiceId}`, mode)} className="font-semibold text-cobalt hover:underline">
                    See the receipt
                  </a>
                  <button type="button" onClick={another} className="ml-4 font-semibold text-cobalt hover:underline">
                    Try another one
                  </button>
                </p>
              )}
              {!open && (
                <p className="mt-4 border-t border-line pt-4 text-[12px] leading-relaxed text-ink-faint">
                  For this page the invoice was paid in advance with test money. The account that paid it becomes yours with the first press, and after that nobody else can approve.
                </p>
              )}
            </aside>
          </div>
        )}
        {(open || none) && <WrongPayment />}
      </main>
    </div>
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

/** A payment from an ordinary wallet, half a unit too high. The contract gives the rest back at once. */
export function WrongPayment() {
  const { mode } = useMode();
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

  const sent = done?.transfer ? fromE7(done.transfer.amountStroops) : null;
  const back = done?.returned ? fromE7(done.returned.amountStroops) : null;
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
              <dd className="font-semibold">{fromE7(done.fundedStroops)} USDC</dd>
            </div>
            <div className="flex justify-between gap-4 border-t border-line pt-1.5 text-forest">
              <dt className="font-semibold">Back in the wallet</dt>
              <dd className="font-bold">{back ? `${back} USDC` : "waiting, see the invoice"}</dd>
            </div>
          </dl>
          {back && <p className="mt-3 text-[14px] text-ink-soft">The transaction that paid the invoice also returned the rest. Nobody had to notice it.</p>}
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
