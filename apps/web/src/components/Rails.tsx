import { useEffect, useState } from "react";
import {
  CCTP_SOURCE_DOMAINS,
  CCTP_STELLAR_TESTNET,
  cctpBurnToStellarParams,
  contractToBytes32Hex,
  decodeJwtClaims,
  fromE7,
  hexToBytes,
  sigDataToJson,
  paidmarkEmbedSnippet,
  SEP24_FINAL_STATUSES,
  toE7,
  type Sep24Transaction,
} from "@paidmark/sdk/browser";
import { api, demoPaysEurc, openClientInvoice, type AnchorInfo, type AppState, type AutopayState, type CctpAttestation, type CctpConfig, type InvoiceView, type PayAsset } from "../api";
import { linkSecret } from "../clientLink";
import { useMode, withMode } from "../mode";
import { signChallenge, type WalletRecord } from "../wallet";
import { CctpReturn } from "./CctpReturn";
import { CrossChainPay } from "./CrossChainPay";
import { PaidmarkCheckout } from "./PaidmarkCheckout";
import checkoutSource from "./PaidmarkCheckout.tsx?raw";
import { AddressLink, Badge, Button, Card, CardHeader, CopyButton, ErrorNote, TxLink, inputClass } from "./ui";

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The invoice a first-time visitor sees first: the USDC showcase, else the newest funded USDC invoice. */
export function showcaseInvoice(state: AppState | null): InvoiceView | null {
  if (!state) return null;
  const id = state.deployment.usdcShowcase?.invoiceId;
  const byId = id !== undefined ? state.invoices.find((i) => Number(i.id) === id) : undefined;
  if (byId) return byId;
  return state.invoices.find((i) => i.pay_symbol === "USDC" && (i.status === "Funded" || i.status === "PartiallyReleased")) ?? null;
}

/** Below the locked work on the first page: one press writes a new invoice to Testnet and opens its checkout, where the visitor pays as the client. */
export function NewInvoiceLinks({ state, wallet }: { state: AppState | null; wallet: WalletRecord | null }) {
  const { mode } = useMode();
  const [busy, setBusy] = useState<PayAsset | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inv = showcaseInvoice(state);
  const rate = state ? Number(state.fx.eur_usd_e7) / Number(state.fx.usdc_usd_e7) : NaN;
  /** Euros first, as long as the demo client still has test EURC. */
  const euros = demoPaysEurc(state);
  const first: PayAsset = euros ? "EURC" : "USDC";

  const pay = async (choice: PayAsset) => {
    setBusy(choice);
    setError(null);
    try {
      // Pressed before the page knew the stock of test EURC: ask first, so an invoice in euros is still paid in euros.
      const asset = state === null && demoPaysEurc(await api.state().catch(() => null)) ? "EURC" : choice;
      const id = await openClientInvoice(wallet?.meta.accountAddress ?? null, asset);
      window.location.assign(withMode(`/?invoice=${id}`, mode));
    } catch (e) {
      setError(errText(e));
      setBusy(null);
    }
  };

  return (
    <div className="mt-6 text-[14px]" data-testid="new-invoice-links">
      <p className="text-ink-soft">Or be the client from the start, with a new invoice over 2.00 EUR:</p>
      <p className="mt-1.5 flex flex-wrap gap-x-5 gap-y-1.5">
        {(euros ? (["EURC", "USDC"] as const) : (["USDC"] as const)).map((asset) => (
          <button key={asset} type="button" onClick={() => void pay(asset)} disabled={busy !== null} className="font-semibold text-cobalt hover:underline disabled:text-ink-faint disabled:no-underline" data-testid={asset === first ? "hero-pay" : "hero-pay-usdc"}>
            {busy === asset ? "Writing the invoice to Stellar..." : asset === "EURC" ? "Pay 2.00 EURC" : `Pay ${Number.isFinite(rate) ? `${(2 * rate).toFixed(2)} ` : ""}USDC at today's rate`}
          </button>
        ))}
        {inv && (
          <a href={withMode(`/?invoice=${inv.id}`, mode)} className="font-semibold text-cobalt hover:underline" data-testid="banner-open-checkout">
            Open invoice #{inv.id}, paid already
          </a>
        )}
      </p>
      <ErrorNote error={error} />
    </div>
  );
}

/** This sale on the seller's own website: the code to copy, and below it the same code at work. */
export function EmbedSnippet({ invoiceId }: { invoiceId: number }) {
  const [card, setCard] = useState(true);
  const [react, setReact] = useState(false);
  const secret = linkSecret(invoiceId);
  const { origin } = window.location;
  const props = [`invoiceId={${invoiceId}}`, ...(card ? (secret ? [`linkSecret="${secret}"`] : []) : ["buttonOnly"]), `origin="${origin}"`];
  const snippet = react ? `// <PaidmarkCheckout ${props.join(" ")} />\n\n${checkoutSource}` : paidmarkEmbedSnippet(origin, invoiceId, undefined, card ? secret : undefined);
  return (
    <div className="rounded-lg border border-line bg-paper p-3" data-testid="embed-snippet">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[13px] font-semibold">Sell this on your own website</p>
        <CopyButton text={snippet} label={react ? "Copy component" : "Copy HTML"} testId="embed-copy" />
      </div>
      <div className="mt-2 flex flex-wrap gap-4 text-[13px]">
        {([[true, "Card with the locked file"], [false, "Pay button only"]] as const).map(([value, label]) => (
          <label key={label} className="flex min-h-11 items-center gap-2">
            <input type="radio" name={`embed-${invoiceId}`} checked={card === value} onChange={() => setCard(value)} />
            {label}
          </label>
        ))}
        <span className="flex gap-4 border-line sm:border-l sm:pl-4">
          {([[false, "HTML"], [true, "React"]] as const).map(([value, label]) => (
            <label key={label} className="flex min-h-11 items-center gap-2">
              <input type="radio" name={`embed-kind-${invoiceId}`} checked={react === value} onChange={() => setReact(value)} />
              {label}
            </label>
          ))}
        </span>
      </div>
      <pre className={`mono mt-1 max-h-60 overflow-auto text-[11px] text-ink-soft ${react ? "" : "whitespace-pre-wrap break-all"}`} data-testid="embed-code">{snippet}</pre>
      <p className="mt-3 text-[12px] font-semibold">What your visitors see</p>
      <div className="mt-1.5" data-testid="embed-preview">
        <PaidmarkCheckout invoiceId={invoiceId} linkSecret={secret ?? ""} buttonOnly={!card} origin={origin} />
      </div>
      <p className="mt-2 text-[12px] text-ink-soft">
        {card
          ? secret
            ? "The tag carries the secret of your client's link, so everyone who opens that page sees the blurred preview. One invoice serves one buyer."
            : "The card shows what the file costs and follows the sale. One invoice serves one buyer."
          : "The script only inserts a link to this invoice and makes no request."}{" "}
        <a className="underline" href="/example/shop" target="_blank" rel="noreferrer">See it in a small shop</a>
      </p>
    </div>
  );
}

/** What the Test Anchor keeps of a deposit. Its SEP-24 `/info` names no fee, so this is what a live deposit cost: 3 paid in, 2.7 USDC out. */
const TEST_ANCHOR_FEE = 0.1;

/** What to pay in, in whole cents, so that at least `stroops` arrive after the anchor's fee. */
const bankAmountFor = (stroops: string, min: number): string => {
  const cents = Math.ceil(Number(stroops) / 1e5 / (1 - TEST_ANCHOR_FEE));
  return Math.max(min, cents / 100).toFixed(2);
};

/** The invoice a bank transfer should pay. */
export interface BankPayment {
  invoiceId: number;
  symbol: string;
  /** USDC the invoice needs. */
  dueStroops: string;
  onPaid: () => void;
}

/**
 * SDF Test Anchor rail, on its own or for one invoice ("I only have money in
 * my bank"). SEP-45 sign-in with the passkey account in this browser, then a
 * SEP-24 interactive USDC deposit or withdrawal. For an invoice the client
 * also signs its payment in advance, so it pays itself when the money arrives.
 */
export function AnchorCard({
  wallet,
  pay,
  onOpenAccount,
  prefetchedInfo,
}: {
  wallet: WalletRecord | null;
  pay?: BankPayment;
  onOpenAccount?: () => void;
  prefetchedInfo?: AnchorInfo | null;
}) {
  const { mode } = useMode();
  const [info, setInfo] = useState<AnchorInfo | null>(prefetchedInfo ?? null);
  const [token, setToken] = useState<string | null>(null);
  const [signed, setSigned] = useState<AutopayState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<{ kind: "deposit" | "withdraw"; url: string; id: string } | null>(null);

  useEffect(() => {
    if (prefetchedInfo) {
      setInfo(prefetchedInfo);
      return;
    }
    let live = true;
    api.anchorInfo().then(
      (v) => live && setInfo(v),
      (e) => live && setError(errText(e)),
    );
    return () => {
      live = false;
    };
  }, [prefetchedInfo]);

  const account = wallet?.meta.accountAddress ?? null;
  const invoiceId = pay?.invoiceId;
  // An order signed before the page was reloaded is still there.
  useEffect(() => {
    setSigned(null);
    if (invoiceId === undefined || !account) return;
    let live = true;
    api.autopay(invoiceId, account).then((s) => live && s.status !== "none" && setSigned(s), () => undefined);
    return () => {
      live = false;
    };
  }, [invoiceId, account]);

  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };
  const signIn = async (w: WalletRecord): Promise<string> => {
    const of = w.meta.accountAddress;
    const ch = await api.anchorChallenge(of);
    if (!ch.serverSignatureValid) throw new Error("the anchor's challenge signature did not verify");
    const sig = await signChallenge(w, hexToBytes(ch.challengeHex32));
    const r = await api.anchorToken({ account: of, authorizationEntries: ch.authorizationEntries, validUntilLedger: ch.validUntilLedger, challengeHex32: ch.challengeHex32, ...sigDataToJson(sig) });
    if (!r.token) throw new Error(`anchor answered HTTP ${r.status}: ${r.anchorError ?? "no token"}`);
    setToken(r.token);
    return r.token;
  };
  const start = async (kind: "deposit" | "withdraw", jwt: string, of: string, amount?: string) => {
    const r = await api.anchorInteractive({ kind, token: jwt, account: of, amount });
    if (!r.url || !r.id) throw new Error(`anchor answered HTTP ${r.status}: ${r.anchorError ?? "no URL"}`);
    setLink({ kind, url: r.url, id: r.id });
  };
  const limits = info?.sep24?.deposit;
  const max = Number(limits?.max_amount ?? 10);
  const bankAmount = pay ? bankAmountFor(pay.dueStroops, Number(limits?.min_amount ?? 1)) : undefined;
  const tooMuch = bankAmount !== undefined && Number(bankAmount) > max;
  const claims = token ? decodeJwtClaims(token) : null;

  /** The payment first, then the bank: the order is on the server before any money can move. */
  const payFromBank = (w: WalletRecord, p: BankPayment) =>
    run("bank", async () => {
      if (signed?.status !== "waiting") {
        const prep = await api.autopayPrepare(p.invoiceId, w.meta.accountAddress, p.symbol);
        const sig = await signChallenge(w, hexToBytes(prep.challengeHex32));
        setSigned(await api.autopaySubmit(p.invoiceId, { requestId: prep.requestId, ...sigDataToJson(sig) }));
      }
      await start("deposit", token ?? (await signIn(w)), w.meta.accountAddress, bankAmount);
    });

  return (
    <Card>
      <CardHeader
        title={pay ? "I only have money in my bank" : "Fund / Cash Out USDC (SDF Test Anchor SEP-45/24)"}
        subtitle={
          pay
            ? mode === "plain"
              ? "You confirm twice with your face or fingerprint: once for this payment, once to sign in at the exchange. Then you make a bank transfer, and the invoice pays itself when the money arrives."
              : "One SAC transfer to the invoice's deposit address, signed now and valid for a day, plus SEP-45 sign-in and a SEP-24 deposit. The transfer is submitted when the USDC is there."
            : mode === "plain"
              ? "Move test dollars in and out through Stellar's reference anchor. You sign in with the same Face ID passkey."
              : "SEP-45 web auth for the C... passkey account (web_auth_verify runs its __check_auth), then SEP-24 interactive USDC deposit and withdraw on testanchor.stellar.org."
        }
        right={<Badge tone={info ? "forest" : "muted"}>{info ? "testanchor.stellar.org" : "Connecting"}</Badge>}
      />
      <div className="space-y-3 p-5 text-[13px]" data-testid="anchor-card">
        {pay ? (
          <p className="text-ink-soft">
            On Testnet, Stellar's own Test Anchor plays the exchange and the bank, so the transfer is a form and no real money moves.
          </p>
        ) : (
          limits && (
            <p className="text-ink-soft">
              USDC deposit {limits.enabled ? "enabled" : "disabled"}, {limits.min_amount} to {limits.max_amount} USDC per transfer on the Test Anchor.
            </p>
          )
        )}
        {!info && !error && (
          <p className="text-[12px] text-ink-faint" data-testid="anchor-loading" aria-live="polite">
            Connecting to the test bank...
          </p>
        )}
        {!wallet || !account ? (
          onOpenAccount ? (
            <Button variant="secondary" onClick={onOpenAccount} testId="anchor-open-account">
              First open my account on this device
            </Button>
          ) : (
            <p className="text-ink-faint">Create a passkey account first; the anchor signs it in by its C... address.</p>
          )
        ) : pay ? (
          tooMuch ? (
            <p className="text-ink-soft">The Test Anchor sells at most {max} USDC at a time, less than this invoice needs.</p>
          ) : (
            !link &&
            signed?.status !== "paid" && (
              <Button variant="forest" onClick={() => void payFromBank(wallet, pay)} busy={busy === "bank" || (!info && !error)} disabled={!info} testId="bank-pay-button">
                {!info && !error ? "Connecting to the test bank..." : signed?.status === "waiting" ? "Continue to the bank transfer" : "Pay by bank transfer"}
              </Button>
            )
          )
        ) : !token ? (
          <Button onClick={() => void run("auth", async () => void (await signIn(wallet)))} busy={busy === "auth"} testId="anchor-signin">
            Sign in to the Test Anchor with my Passkey (SEP-45)
          </Button>
        ) : (
          <>
            <p className="text-forest" data-testid="anchor-signed-in">
              Signed in{claims?.sub ? ` as ${String(claims.sub).slice(0, 6)}...` : ""}. The token stays in this page only.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button variant="forest" onClick={() => void run("deposit", () => start("deposit", token, account))} busy={busy === "deposit"} testId="anchor-deposit">
                Deposit USDC
              </Button>
              <Button variant="secondary" onClick={() => void run("withdraw", () => start("withdraw", token, account))} busy={busy === "withdraw"} testId="anchor-withdraw">
                Cash out USDC
              </Button>
            </div>
          </>
        )}
        {link && (
          <p>
            <a className="font-semibold text-cobalt underline" href={link.url} target="_blank" rel="noopener noreferrer" data-testid="anchor-interactive-link">
              {pay ? "Open the bank transfer form" : `Continue the ${link.kind} on testanchor.stellar.org`}
            </a>
            {pay && (
              <span className="text-ink-soft" data-testid="bank-amount">
                {" "}
                and enter <strong className="num text-ink">{bankAmount}</strong> as the amount. The Test Anchor keeps 10% of it. Any name and e-mail will do.
              </span>
            )}
          </p>
        )}
        {link && token && wallet && <AnchorTransfer key={link.id} id={link.id} kind={link.kind} token={token} wallet={wallet} />}
        {pay && account && signed && <AutopayProgress invoiceId={pay.invoiceId} payer={account} first={signed} onPaid={pay.onPaid} />}
        <ErrorNote error={error} />
      </div>
    </Card>
  );
}

/** Follows a payment that was signed before the money is there. */
function AutopayProgress({ invoiceId, payer, first, onPaid }: { invoiceId: number; payer: string; first: AutopayState; onPaid: () => void }) {
  const [s, setS] = useState(first);
  const waiting = s.status === "waiting";
  useEffect(() => {
    if (!waiting) return;
    let live = true;
    const t = setInterval(() => void api.autopay(invoiceId, payer).then((x) => live && setS(x), () => undefined), 5000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [invoiceId, payer, waiting]);
  useEffect(() => {
    if (s.status === "paid") onPaid();
  }, [s.status, onPaid]);

  const missing = BigInt(s.amountStroops ?? 0) - BigInt(s.balanceStroops ?? 0);
  // Rounded up to a cent, so the amount shown is never too small.
  const cents = (v: bigint) => fromE7(((v + 99_999n) / 100_000n) * 100_000n, 2);
  return (
    <div className={`rounded-lg border p-3 ${s.status === "paid" ? "border-forest/30 bg-forest-wash" : "border-line bg-paper"}`} data-testid="autopay" aria-live="polite">
      {waiting ? (
        <p className="text-ink-soft">
          Your payment is signed. This invoice pays itself as soon as{" "}
          <span className="num font-semibold text-ink">{cents(BigInt(s.amountStroops ?? 0))} USDC</span> are in your account
          {missing > 0n && s.balanceStroops && s.balanceStroops !== "0" ? ` (${cents(missing)} still missing)` : ""}. You can close this page.
        </p>
      ) : s.status === "paid" ? (
        <p className="font-semibold text-forest">
          The money arrived and paid the invoice. {s.txHash && <TxLink hash={s.txHash} />}
        </p>
      ) : (
        <p className="text-ochre">The signed payment did not go through: {s.error ?? s.status}. Nothing left your account, or it came back to it.</p>
      )}
    </div>
  );
}

const ANCHOR_STATUS: Record<string, string> = {
  incomplete: "Fill in the anchor's form in the other tab.",
  pending_user_transfer_start: "The anchor is waiting for your USDC.",
  pending_user_transfer_complete: "The anchor received your USDC.",
  pending_anchor: "The anchor is processing the transfer.",
  pending_stellar: "The transfer is on its way on Stellar.",
  pending_external: "The bank transfer is on its way.",
  completed: "Done. The anchor completed the transfer.",
};

/** Follows one SEP-24 transfer to its end; a withdrawal's USDC leaves with one passkey tap. */
function AnchorTransfer({ id, kind, token, wallet }: { id: string; kind: "deposit" | "withdraw"; token: string; wallet: WalletRecord }) {
  const [tx, setTx] = useState<Sep24Transaction | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const final = !!tx && SEP24_FINAL_STATUSES.includes(tx.status);

  useEffect(() => {
    if (final) return;
    let live = true;
    const load = () => api.anchorTransaction(token, id).then((t) => live && setTx(t), () => undefined);
    void load();
    const t = setInterval(() => void load(), 4000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [token, id, final]);

  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      const p = await api.anchorCashoutPrepare({ token, id, account: wallet.meta.accountAddress });
      const sig = await signChallenge(wallet, hexToBytes(p.challengeHex32));
      setSent((await api.anchorCashoutSubmit({ requestId: p.requestId, ...sigDataToJson(sig) })).txHash);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  if (!tx) return null;
  const currency = tx.amount_out_asset?.split(":")[1] ?? "";
  return (
    <div className="space-y-2 rounded-lg border border-line bg-paper p-3" data-testid="anchor-transfer" aria-live="polite">
      <p className={tx.status === "completed" ? "font-semibold text-forest" : "text-ink"} data-testid="anchor-status">
        {ANCHOR_STATUS[tx.status] ?? tx.message ?? tx.status}
      </p>
      {tx.amount_in && tx.amount_out && (
        <p className="num text-ink-soft">
          {kind === "withdraw" ? `${Number(tx.amount_in)} USDC out, ${Number(tx.amount_out)} ${currency} to the bank account` : `${Number(tx.amount_out)} USDC to your account`}
        </p>
      )}
      {kind === "withdraw" && tx.status === "pending_user_transfer_start" && !sent && (
        <Button variant="forest" onClick={() => void send()} busy={busy} testId="anchor-send">
          Send {Number(tx.amount_in)} USDC with my Passkey (0 XLM fee)
        </Button>
      )}
      {(sent ?? tx.stellar_transaction_id) && (
        <p>
          USDC transfer: <TxLink hash={(sent ?? tx.stellar_transaction_id)!} />
        </p>
      )}
      <ErrorNote error={error} />
    </div>
  );
}

/**
 * Circle CCTP V2 into the buyer's passkey account: burn USDC on an EVM
 * testnet, then Circle's attestation lets the CctpForwarder mint it on
 * Stellar to the `C...` account; one passkey tap then pays the invoice.
 */
export function CctpPanel({
  account,
  wallet,
  dueStroops,
  onArrived,
  onOpenAccount,
  prefetchedConfig,
}: {
  account: string | null;
  wallet?: WalletRecord | null;
  dueStroops?: string;
  onArrived?: () => void;
  onOpenAccount?: () => void;
  prefetchedConfig?: CctpConfig | null;
}) {
  const { mode } = useMode();
  const [cfg, setCfg] = useState<CctpConfig | null>(prefetchedConfig ?? null);
  const [domain, setDomain] = useState(6);
  const [hash, setHash] = useState("");
  const [att, setAtt] = useState<CctpAttestation | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [minted, setMinted] = useState<{ txHash: string; amountStroops: string } | null>(null);

  useEffect(() => {
    if (prefetchedConfig) {
      setCfg(prefetchedConfig);
      return;
    }
    let live = true;
    api.cctpConfig().then(
      (v) => live && setCfg(v),
      (e) => live && setError(errText(e)),
    );
    return () => {
      live = false;
    };
  }, [prefetchedConfig]);

  const params = account ? cctpBurnToStellarParams(account, cfg?.cctpForwarder ?? CCTP_STELLAR_TESTNET.cctpForwarder) : null;
  const lookup = async () => {
    setBusy("lookup");
    setError(null);
    setAtt(null);
    try {
      setAtt(await api.cctpAttestation(domain, hash.trim()));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };
  const ready = att?.messages.find((m) => m.readyToReceive && m.message && m.attestation) ?? null;
  const receive = async () => {
    if (!ready?.message || !ready.attestation) return;
    setBusy("receive");
    setError(null);
    try {
      const r = await api.cctpReceive(ready.message, ready.attestation);
      setMinted({ txHash: r.txHash, amountStroops: r.amountStroops });
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <Card>
      <CardHeader
        title={mode === "plain" ? "Pay with USDC from another chain" : "Pay from Ethereum / Base / Arbitrum USDC (Circle CCTP -> Passkey Account)"}
        subtitle={
          mode === "plain"
            ? "Have USDC on another chain? Circle moves it to your Paidmark account on Stellar; then one Face ID tap pays the invoice."
            : "CCTP V2 depositForBurnWithHook to domain 27: mintRecipient and destinationCaller are the CctpForwarder, hookData names your C... passkey account as forwardRecipient."
        }
        right={<Badge tone={cfg?.live.reachable ? "forest" : "muted"}>{cfg ? (cfg.live.reachable ? "Domain 27 live" : "Checking") : "Connecting"}</Badge>}
      />
      <div className="space-y-3 p-5 text-[13px]" data-testid="cctp-panel">
        {!cfg && !error && (
          <p className="text-[12px] text-ink-faint" data-testid="cctp-loading" aria-live="polite">
            Checking Circle transfer routes...
          </p>
        )}
        {account && <CrossChainPay account={account} dueStroops={dueStroops} config={cfg} onArrived={onArrived} />}
        {account && wallet && <CctpReturn account={account} wallet={wallet} />}
        {!account && onOpenAccount && (
          <Button variant="secondary" onClick={onOpenAccount} testId="cctp-open-account">
            First open my account on this device
          </Button>
        )}
        <details open={!account && !onOpenAccount}>
          <summary className="cursor-pointer text-[12px] font-semibold text-ink-faint">Manual steps and burn parameters</summary>
          <div className="mt-3 space-y-3">
        <p className="text-ink-soft">
          Circle's forwarder pays a C... or G... address, not a W... invoice address, so the USDC lands in your passkey account first. Pay the W... invoice
          from there with one tap.
        </p>
        {params ? (
          <div className="space-y-2 rounded-lg border border-line bg-paper p-3">
            <Param label="destinationDomain" value={String(params.destinationDomain)} />
            <Param label="mintRecipient (CctpForwarder)" value={params.mintRecipient} />
            <Param label="destinationCaller (CctpForwarder)" value={params.destinationCaller} />
            <Param label="hookData (forwardRecipient = your passkey account)" value={params.hookData} />
            <Param label="Your C... account as bytes32 (reference only, never the mintRecipient)" value={contractToBytes32Hex(account!)} />
          </div>
        ) : (
          <p className="text-ink-faint">Create a passkey account first; its C... address goes into the burn's hook data.</p>
        )}
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-[12px] font-semibold text-ink-faint">
            Source chain
            <select className={`${inputClass} mt-1`} value={domain} onChange={(e) => setDomain(Number(e.target.value))} data-testid="cctp-domain">
              {(cfg?.sourceDomains ?? CCTP_SOURCE_DOMAINS).map((d) => (
                <option key={d.domain} value={d.domain}>
                  {d.name} (domain {d.domain})
                </option>
              ))}
            </select>
          </label>
          <label className="min-w-0 flex-1 text-[12px] font-semibold text-ink-faint">
            Burn transaction hash
            <input className={`${inputClass} mt-1`} value={hash} onChange={(e) => setHash(e.target.value)} placeholder="0x..." data-testid="cctp-hash" />
          </label>
          <Button variant="secondary" onClick={() => void lookup()} busy={busy === "lookup"} disabled={!/^(0x)?[0-9a-fA-F]{64}$/.test(hash.trim())} testId="cctp-lookup">
            Check Circle attestation
          </Button>
        </div>
        {att && (
          <p className="text-ink-soft" data-testid="cctp-attestation">
            {att.messages.length === 0
              ? `Circle sandbox: ${att.error ?? "no message yet"} (HTTP ${att.status})`
              : att.messages.map((m) => `${m.status ?? "unknown"}${m.forwardRecipient ? ` to ${m.forwardRecipient.slice(0, 6)}...` : ""}`).join(", ")}
          </p>
        )}
        {ready && (
          <Button variant="forest" onClick={() => void receive()} busy={busy === "receive"} testId="cctp-receive">
            Mint into my passkey account (0 XLM fee)
          </Button>
        )}
        {minted && (
          <p className="text-forest">
            Minted {fromE7(minted.amountStroops, 2)} USDC: <TxLink hash={minted.txHash} />
          </p>
        )}
        {cfg && (
          <p className="text-[11px] text-ink-faint">
            TokenMessengerMinter <AddressLink address={cfg.tokenMessengerMinter} />, MessageTransmitter <AddressLink address={cfg.messageTransmitter} />, CctpForwarder{" "}
            <AddressLink address={cfg.cctpForwarder} />
          </p>
        )}
          </div>
        </details>
        <ErrorNote error={error} />
      </div>
    </Card>
  );
}

function Param({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">{label}</span>
        <CopyButton text={value} label="Copy" />
      </div>
      <p className="mono mt-0.5 break-all text-[11px] text-ink">{value}</p>
    </div>
  );
}
