import { useEffect, useRef, useState } from "react";
import { acceptedSymbols, buildSep0007PayUri, deriveDepositBoxAddress, fromE7, stroopsToSep7Amount, testnetIssuerOf } from "@paidmark/sdk/browser";
import { api, type DepositBoxInfo, type FundFromBoxInput, type InvoiceView } from "../api";
import { useMode } from "../mode";
import { hasStellarWallet } from "../stellarWallet";
import { Qr } from "./Qr";
import { Badge, Button, CopyButton, ErrorNote, short } from "./ui";

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
/** Placeholder for the sender: a `stellar keys` identity name (or address) on Testnet. */
export const CLI_ACCOUNT_PLACEHOLDER = "<YOUR_TESTNET_ACCOUNT>";
export const ACCOUNT_RE = /^[GC][A-Z2-7]{55}$/;
const POLL_MS = 5_000;

/** SEP-0007 `web+stellar:pay` URI for an invoice's live amount, paid to `destination` without a memo. */
export function invoicePayUri(inv: InvoiceView, destination: string, dueStroops: string): string {
  const issuer = testnetIssuerOf(inv.pay_symbol);
  return buildSep0007PayUri({
    destination,
    amount: stroopsToSep7Amount(dueStroops),
    assetCode: issuer ? inv.pay_symbol : undefined,
    assetIssuer: issuer,
    networkPassphrase: TESTNET_PASSPHRASE,
    msg: `Paidmark invoice #${inv.id}: ${inv.reference}`.slice(0, 300),
  });
}

/** `stellar` CLI token transfer of `amountStroops` on the invoice's settlement token to `destination`. */
export function invoiceCliCommand(payToken: string, destination: string, amountStroops: string, account: string = CLI_ACCOUNT_PLACEHOLDER): string {
  return [
    `stellar contract invoke --id ${payToken} --source-account ${account} \\`,
    `  --rpc-url ${TESTNET_RPC_URL} --network-passphrase "${TESTNET_PASSPHRASE}" \\`,
    `  --send=yes -- transfer --from ${account} --to ${destination} --amount ${amountStroops}`,
  ].join("\n");
}

/**
 * External wallet checkout. With the Freighter (Varial) extension the payer
 * signs the deposit itself, and the sponsor pays the network fee. For every
 * other wallet the payer names the account that owns the payment
 * and gets a deposit address derived, in this browser, from the invoice and
 * that account. Any wallet pays it with a plain transfer; when the money is
 * there the page locks it into the escrow, which needs no signature.
 */
export function ExternalWalletPay({
  inv,
  escrowId,
  dueStroops,
  externalAccount,
  busy,
  withinGuard,
  withinDemoCap = true,
  onFund,
  onStellarWallet,
  onReconcile,
}: {
  /** The invoice as it reads in the token the client chose. */
  inv: InvoiceView;
  escrowId: string;
  dueStroops: string;
  externalAccount: string | null;
  busy: string | null;
  withinGuard: boolean;
  /** False above the 50 EUR / 55 USD demo funding cap: the demo wallet will not pay. */
  withinDemoCap?: boolean;
  onFund: (input: FundFromBoxInput) => void;
  /** Pays with one signature of the wallet extension. */
  onStellarWallet: () => void;
  /** Arbiter path for a transfer that went to the shared W... address. */
  onReconcile: (payer: string) => void;
}) {
  const plain = useMode().mode === "plain";
  const [typed, setTyped] = useState("");
  const [address, setAddress] = useState<string | null>(null);
  const [box, setBox] = useState<DepositBoxInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [extension, setExtension] = useState(false);
  const payer = inv.payer ?? (ACCOUNT_RE.test(typed) ? typed : null);

  useEffect(() => {
    setAddress(null);
    setBox(null);
    setError(null);
    if (!payer || !escrowId) return;
    let live = true;
    deriveDepositBoxAddress({ escrowContractId: escrowId, invoiceId: inv.id, payer, networkPassphrase: TESTNET_PASSPHRASE }).then(
      (a) => live && setAddress(a),
      () => live && setError("This is not a valid Stellar account. Check it for typing mistakes."),
    );
    return () => {
      live = false;
    };
  }, [payer, escrowId, inv.id]);

  useEffect(() => {
    let live = true;
    void hasStellarWallet().then((found) => live && setExtension(found));
    return () => {
      live = false;
    };
  }, []);

  // Watch the address while the panel is open; a failed read is retried by the next one.
  useEffect(() => {
    if (!payer || !address) return;
    let live = true;
    const read = () =>
      api.depositBox(Number(inv.id), payer).then(
        (b) => {
          if (!live) return;
          if (b.address === address) setBox(b);
          else setError("The server named a different deposit address than this browser computed. Do not pay; reload the page.");
        },
        () => undefined,
      );
    void read();
    const t = setInterval(() => void read(), POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [payer, address, inv.id]);

  // Lock the money as soon as it covers the invoice; once per balance, so a refusal is shown, not repeated.
  // The address takes every token of the invoice, so what arrived counts, whatever was chosen on this page.
  const got = box ? (box.tokens.find((t) => t.fundable) ?? box.tokens.find((t) => t.balanceStroops !== "0") ?? null) : null;
  const tried = useRef("");
  useEffect(() => {
    if (!box || !got?.fundable || busy) return;
    const seen = `${box.address}:${got.paySymbol}:${got.balanceStroops}`;
    if (tried.current === seen) return;
    tried.current = seen;
    onFund({ mode: "already-sent", payer: box.payer });
  }, [box, got, busy, onFund]);

  const xlm = inv.pay_symbol === "XLM";
  const amount = stroopsToSep7Amount(dueStroops);
  const boundToOther = !!inv.payer && inv.payer !== externalAccount;
  const canDemo = !boundToOther && !!externalAccount && withinDemoCap;
  const uri = address ? invoicePayUri(inv, address, dueStroops) : null;
  const cli = address ? invoiceCliCommand(inv.pay_token, address, dueStroops) : null;
  const received = BigInt(got?.balanceStroops ?? 0);
  const missing = BigInt(got?.dueStroops ?? dueStroops) - received;
  const accepted = acceptedSymbols(inv);

  return (
    <div className="rounded-lg border border-line p-4" data-testid="sep7-panel">
      {extension && (!inv.payer || inv.payer.startsWith("G")) && (
        <div className="mb-4 border-b border-line pb-4" data-testid="stellar-wallet-pay">
          <Button variant="cobalt" onClick={onStellarWallet} busy={busy === "Paid"} disabled={busy !== null || !withinGuard} testId="stellar-wallet-pay-button">
            Pay with Freighter (Varial)
          </Button>
          <p className="mt-1.5 text-[12px] text-ink-faint">
            {plain
              ? `One signature in your wallet pays ${amount} ${inv.pay_symbol}. There is no network fee for you, and any refund comes back to the same account.`
              : `signAuthEntry over deposit_for_invoice: ${amount} ${inv.pay_symbol} from your account, submitted in the sponsor's FeeBumpTransaction. The same key approves milestones.`}
          </p>
          <p className="mt-3 text-[12px] font-semibold text-ink-soft">Or send it from any other wallet:</p>
        </div>
      )}
      {inv.payer ? (
        <p className="text-[13px] text-ink-soft">
          {plain ? "This invoice is for the account" : "Bound payer"} <span className="mono">{short(inv.payer, 6, 6)}</span>. {plain ? "Any refund goes back there." : "Every refund goes to it."}
        </p>
      ) : (
        <label className="block text-[13px] font-semibold text-ink">
          Your Stellar account
          <span className="block text-[12px] font-normal text-ink-faint">
            {plain ? "The payment counts as yours and any refund comes back to this account. You can send from any wallet." : "Binds as payer: it approves milestones and receives every refund. The transfer itself may come from any wallet."}
          </span>
          <input
            className="mono mt-1.5 block w-full min-w-0 rounded-lg border border-line bg-white px-3 py-2 text-[12px] font-normal text-ink"
            value={typed}
            onChange={(e) => setTyped(e.target.value.trim())}
            placeholder="GABC..."
            spellCheck={false}
            autoComplete="off"
            data-testid="deposit-payer"
          />
        </label>
      )}
      {error && (
        <div className="mt-3">
          <ErrorNote error={error} />
        </div>
      )}

      {address && uri && cli && !error && (
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap gap-4">
            <div className="shrink-0 self-start rounded-lg border border-line p-1.5" data-testid="sep7-qr">
              <Qr value={uri} size={184} label="QR code of the SEP-0007 payment URI" />
            </div>
            <div className="min-w-0 flex-1 space-y-2">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Send exactly</p>
                <p className="num text-[24px] leading-tight font-bold" data-testid="sep7-amount">
                  {amount} {inv.pay_symbol}
                </p>
                <p className="num text-[11px] text-ink-faint">{inv.pay_symbol === "EURC" ? "1 EUR is 1 EURC" : plain ? "At today's live rate" : `${dueStroops} stroops, live Reflector quote`}</p>
              </div>
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">To your address for this invoice</p>
                <p className="mono text-[12px] break-all text-balance select-all" data-testid="deposit-address">
                  {address}
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <span data-testid="sep7-no-memo">
                  <Badge tone="forest">No memo required</Badge>
                </span>
                <Badge tone="muted">Stellar Testnet</Badge>
                <Badge tone="muted">{xlm ? "Native XLM" : `${inv.pay_symbol} (Circle Testnet issuer)`}</Badge>
              </div>
              <div className="flex flex-wrap gap-2 pt-1">
                <CopyButton text={address} label="Copy Address" testId="deposit-copy" />
                <a
                  href={uri}
                  className="inline-flex items-center justify-center rounded-lg border border-cobalt bg-cobalt px-3.5 py-2 text-[13px] font-semibold text-white hover:bg-blue-800"
                  data-testid="sep7-open"
                >
                  Open in Stellar Wallet (SEP-0007)
                </a>
                <CopyButton text={uri} label="Copy URI" testId="sep7-copy" />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-paper px-3 py-2.5 text-[13px]" data-testid="deposit-status" aria-live="polite">
            {received === 0n ? (
              <>
                <Badge tone="muted">Waiting for your payment</Badge>
                <span className="text-ink-soft">This page checks the address every few seconds and locks the payment by itself.</span>
              </>
            ) : box && got?.fundable ? (
              <>
                <Badge tone="forest">
                  {fromE7(got.balanceStroops, 4)} {got.paySymbol} received
                </Badge>
                <span className="text-ink-soft">{busy === "already-sent" ? "Locking it into the escrow..." : "It covers the invoice."}</span>
                {!busy && (
                  <Button variant="secondary" onClick={() => onFund({ mode: "already-sent", payer: box.payer })} testId="deposit-lock">
                    Lock it in now
                  </Button>
                )}
              </>
            ) : (
              <>
                <Badge tone="ochre">
                  {fromE7(received, 4)} {got?.paySymbol} received
                </Badge>
                <span className="text-ink-soft">
                  {fromE7(missing > 0n ? missing : 0n, 4)} {got?.paySymbol} is still missing. Send the rest to the same address.
                </span>
              </>
            )}
          </div>

          <p className="text-[12px] text-ink-faint" data-testid="deposit-note">
            {accepted.length > 1 && `It takes ${accepted.slice(0, -1).join(", ")} or ${accepted.at(-1)}, and whichever arrives pays the invoice. `}
            {plain
              ? `This address belongs to invoice #${inv.id} and your account only. There is no memo to forget. If you send too much, the rest comes back to you by itself; money sent here can go nowhere else.`
              : `deposit_box(${inv.id}, payer): derived in this browser from the escrow, the invoice id and the payer. fund_from_box and refund_box need no signature and can only move the balance into this invoice or back to this payer; an excess is refunded right after the lock.`}
          </p>

          <details className="rounded-lg border border-line px-3 py-2" data-testid="cli-panel">
            <summary className="cursor-pointer text-[12px] font-semibold text-ink-soft select-none">Send it with the stellar CLI</summary>
            <pre className="mono mt-2 rounded-lg border border-line bg-paper px-3 py-2 text-[11px] whitespace-pre-wrap break-all text-ink-soft" data-testid="cli-command">
              {cli}
            </pre>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-ink-faint">
              <CopyButton text={cli} label="Copy CLI Command" testId="cli-copy" />
              <span className="min-w-0 flex-1">
                Replace <span className="mono">{CLI_ACCOUNT_PLACEHOLDER}</span> with a funded Testnet identity (<span className="mono">stellar keys generate --fund</span>)
                {xlm ? "" : ` that holds Testnet ${inv.pay_symbol}`}.
              </span>
            </div>
          </details>
        </div>
      )}

      <div className="mt-4 border-t border-line pt-3">
        <Button variant="forest" onClick={() => onFund({ mode: "demo-wallet", pay: inv.pay_symbol })} busy={busy === "demo-wallet"} disabled={!canDemo || busy !== null || !withinGuard} testId="deposit-demo">
          No wallet? Let the demo wallet pay
        </Button>
        {canDemo && (
          <Button className="mt-2 sm:mt-0 sm:ml-2" variant="secondary" onClick={() => onFund({ mode: "demo-wallet", tooMuch: true, pay: inv.pay_symbol })} disabled={busy !== null || !withinGuard} testId="deposit-demo-more">
            Let it pay 0.50 {inv.pay_symbol} too much
          </Button>
        )}
        <p className="mt-1.5 text-[12px] text-ink-faint" data-testid="deposit-demo-note">
          {!withinDemoCap
            ? "The demo wallet only pays invoices up to 50 EUR (55 USD); send this one from your own wallet."
            : boundToOther
              ? "This invoice is bound to another payer, so the demo wallet cannot pay it."
              : externalAccount
                ? `The server's Testnet wallet ${short(externalAccount, 4, 4)} sends a plain transfer of ${amount} ${inv.pay_symbol} to its own address for this invoice, then the payment is locked. No fee for you.`
                : "The demo wallet is not available right now."}
        </p>
      </div>

      {payer && (
        <details className="mt-3 border-t border-line pt-3 text-[12px]" data-testid="muxed-reconcile">
          <summary className="cursor-pointer font-semibold text-ink-soft select-none">Already sent it to the shared W... address?</summary>
          <p className="mt-2 text-ink-faint">
            That address is the escrow itself with the invoice number inside. The contract cannot see who sent a past transfer to it, so the escrow arbiter first checks the transfer event from{" "}
            <span className="mono">{short(payer, 4, 4)}</span> and then signs <span className="mono">reconcile_direct_muxed_deposit</span>. The address above needs no arbiter.
          </p>
          <Button className="mt-2" variant="secondary" onClick={() => onReconcile(payer)} busy={busy === "reconcile"} disabled={busy !== null} testId="sep7-reconcile">
            Match my W... transfer
          </Button>
        </details>
      )}
    </div>
  );
}
