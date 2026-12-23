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
  splitAmount,
  waybillEmbedSnippet,
  SEP24_FINAL_STATUSES,
  type Sep24Transaction,
} from "@waybill/sdk/browser";
import { api, type AnchorInfo, type AppState, type CctpAttestation, type CctpConfig, type InvoiceView } from "../api";
import { useMode } from "../mode";
import { signChallenge, type WalletRecord } from "../wallet";
import { CrossChainPay } from "./CrossChainPay";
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

/**
 * Landing flow: the live EUR -> USDC showcase invoice, its client checkout
 * and its 80/15/5 split, before the visitor creates a wallet.
 */
export function LiveCheckoutBanner({ state, onOpenEscrow }: { state: AppState | null; onOpenEscrow: (id: number) => void }) {
  const { mode } = useMode();
  const inv = showcaseInvoice(state);
  if (!inv) return null;
  const id = Number(inv.id);
  const funded = BigInt(inv.funded_amount || "0");
  const shares = splitAmount(funded, inv.splits.map((s) => Number(s.bps)));
  const names = ["Contractor", "Tax vault", "Studio ops"];
  return (
    <section className="my-6 rounded-xl border border-cobalt/25 bg-cobalt-wash/60 p-4 sm:p-5" data-testid="live-checkout-banner">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[12px] font-semibold uppercase tracking-[0.12em] text-cobalt">{mode === "plain" ? "Live checkout and split preview" : "Live showcase invoice"}</p>
          <p className="mt-1 text-[16px] font-bold text-ink">
            Invoice #{id}: {fromE7(inv.invoice_amount_e7, 2)} EUR paid as {fromE7(inv.funded_amount, 2)} {inv.pay_symbol}
          </p>
          <p className="mt-0.5 text-[13px] text-ink-soft">
            {mode === "plain"
              ? "This is what your client sees, and how each approved milestone splits. No wallet needed to look."
              : `${inv.reference}: ${inv.status}, locked at ${fromE7(inv.locked_fx_rate_e7, 4)} ${inv.pay_symbol}/EUR, CAP-84 ${inv.muxedAddress.slice(0, 8)}...`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a
            href={`/?invoice=${id}`}
            className="inline-flex items-center rounded-lg border border-ink bg-ink px-3.5 py-2 text-[13px] font-semibold text-white hover:bg-black"
            data-testid="banner-open-checkout"
          >
            Open the client checkout
          </a>
          <Button variant="secondary" onClick={() => onOpenEscrow(id)} testId="banner-open-escrow">
            See escrow and split
          </Button>
        </div>
      </div>
      <div className="mt-3 grid gap-2 sm:grid-cols-3" data-testid="banner-split">
        {inv.splits.map((s, i) => (
          <div key={s.recipient} className="min-w-0 rounded-lg border border-line bg-white px-3 py-2">
            <div className="flex items-baseline justify-between gap-2 text-[12px]">
              <span className="font-semibold text-ink">{names[i] ?? `Recipient ${i + 1}`}</span>
              <span className="num text-ink-faint">{(Number(s.bps) / 100).toFixed(0)}%</span>
            </div>
            <div className="mt-1 h-1.5 rounded-full bg-paper">
              <div className="h-1.5 rounded-full bg-cobalt" style={{ width: `${Number(s.bps) / 100}%` }} />
            </div>
            <p className="num mt-1 text-[12px] text-ink-soft">
              {fromE7((shares[i] ?? 0n).toString(), 4)} {inv.pay_symbol} over all milestones
            </p>
          </div>
        ))}
      </div>
    </section>
  );
}

/** Copyable "Pay with Waybill" embed snippet for one invoice. */
export function EmbedSnippet({ invoiceId }: { invoiceId: number }) {
  const snippet = waybillEmbedSnippet(window.location.origin, invoiceId);
  return (
    <div className="rounded-lg border border-line bg-paper p-3" data-testid="embed-snippet">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[13px] font-semibold">Embed a "Pay with Waybill (EUR -&gt; USDC)" button</p>
        <CopyButton text={snippet} label="Copy HTML" testId="embed-copy" />
      </div>
      <pre className="mono mt-2 overflow-x-auto whitespace-pre-wrap break-all text-[11px] text-ink-soft">{snippet}</pre>
      <p className="mt-1 text-[11px] text-ink-faint">0 dependencies and 0 network requests: the script only inserts a link to this invoice's checkout.</p>
    </div>
  );
}

/**
 * SDF Test Anchor rail: SEP-45 sign-in with the passkey account in this
 * browser, then a SEP-24 interactive USDC deposit or withdrawal.
 */
export function AnchorCard({ wallet }: { wallet: WalletRecord | null }) {
  const { mode } = useMode();
  const [info, setInfo] = useState<AnchorInfo | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<{ kind: "deposit" | "withdraw"; url: string; id: string } | null>(null);

  useEffect(() => {
    api.anchorInfo().then(setInfo, (e) => setError(errText(e)));
  }, []);

  const account = wallet?.meta.accountAddress ?? null;
  const signIn = async () => {
    if (!wallet || !account) return;
    setBusy("auth");
    setError(null);
    try {
      const ch = await api.anchorChallenge(account);
      if (!ch.serverSignatureValid) throw new Error("the anchor's challenge signature did not verify");
      const sig = await signChallenge(wallet, hexToBytes(ch.challengeHex32));
      const r = await api.anchorToken({ account, authorizationEntries: ch.authorizationEntries, validUntilLedger: ch.validUntilLedger, challengeHex32: ch.challengeHex32, ...sigDataToJson(sig) });
      if (!r.token) throw new Error(`anchor answered HTTP ${r.status}: ${r.anchorError ?? "no token"}`);
      setToken(r.token);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };
  const start = async (kind: "deposit" | "withdraw") => {
    if (!token || !account) return;
    setBusy(kind);
    setError(null);
    try {
      const r = await api.anchorInteractive({ kind, token, account });
      if (!r.url || !r.id) throw new Error(`anchor answered HTTP ${r.status}: ${r.anchorError ?? "no URL"}`);
      setLink({ kind, url: r.url, id: r.id });
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };
  const limits = info?.sep24?.deposit;
  const claims = token ? decodeJwtClaims(token) : null;
  return (
    <Card>
      <CardHeader
        title="Fund / Cash Out USDC (SDF Test Anchor SEP-45/24)"
        subtitle={
          mode === "plain"
            ? "Move test dollars in and out through Stellar's reference anchor. You sign in with the same FaceID passkey."
            : "SEP-45 web auth for the C... passkey account (web_auth_verify runs its __check_auth), then SEP-24 interactive USDC deposit and withdraw on testanchor.stellar.org."
        }
        right={<Badge tone={info ? "forest" : "muted"}>{info ? "testanchor.stellar.org" : "Connecting"}</Badge>}
      />
      <div className="space-y-3 p-5 text-[13px]" data-testid="anchor-card">
        {limits && (
          <p className="text-ink-soft">
            USDC deposit {limits.enabled ? "enabled" : "disabled"}, {limits.min_amount} to {limits.max_amount} USDC per transfer on the Test Anchor.
          </p>
        )}
        {!account ? (
          <p className="text-ink-faint">Create a passkey account above first; the anchor signs it in by its C... address.</p>
        ) : !token ? (
          <Button onClick={() => void signIn()} busy={busy === "auth"} testId="anchor-signin">
            Sign in to the Test Anchor with my Passkey (SEP-45)
          </Button>
        ) : (
          <>
            <p className="text-forest" data-testid="anchor-signed-in">
              Signed in{claims?.sub ? ` as ${String(claims.sub).slice(0, 6)}...` : ""}. The token stays in this page only.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button variant="forest" onClick={() => void start("deposit")} busy={busy === "deposit"} testId="anchor-deposit">
                Deposit USDC
              </Button>
              <Button variant="secondary" onClick={() => void start("withdraw")} busy={busy === "withdraw"} testId="anchor-withdraw">
                Cash out USDC
              </Button>
            </div>
          </>
        )}
        {link && (
          <p>
            <a className="font-semibold text-cobalt underline" href={link.url} target="_blank" rel="noopener noreferrer" data-testid="anchor-interactive-link">
              Continue the {link.kind} on testanchor.stellar.org
            </a>
          </p>
        )}
        {link && token && wallet && <AnchorTransfer key={link.id} id={link.id} kind={link.kind} token={token} wallet={wallet} />}
        <ErrorNote error={error} />
      </div>
    </Card>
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
export function CctpPanel({ account, dueStroops, onArrived }: { account: string | null; dueStroops?: string; onArrived?: () => void }) {
  const { mode } = useMode();
  const [cfg, setCfg] = useState<CctpConfig | null>(null);
  const [domain, setDomain] = useState(6);
  const [hash, setHash] = useState("");
  const [att, setAtt] = useState<CctpAttestation | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [minted, setMinted] = useState<{ txHash: string; amountStroops: string } | null>(null);

  useEffect(() => {
    api.cctpConfig().then(setCfg, (e) => setError(errText(e)));
  }, []);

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
            ? "Have USDC on another chain? Circle moves it to your Waybill account on Stellar; then one FaceID tap pays the invoice."
            : "CCTP V2 depositForBurnWithHook to domain 27: mintRecipient and destinationCaller are the CctpForwarder, hookData names your C... passkey account as forwardRecipient."
        }
        right={<Badge tone={cfg?.live.reachable ? "forest" : "muted"}>{cfg ? (cfg.live.reachable ? "Domain 27 live" : "Checking") : "Connecting"}</Badge>}
      />
      <div className="space-y-3 p-5 text-[13px]" data-testid="cctp-panel">
        {account && <CrossChainPay account={account} dueStroops={dueStroops} config={cfg} onArrived={onArrived} />}
        <details open={!account}>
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
