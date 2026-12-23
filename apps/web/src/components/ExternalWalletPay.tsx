import { useState } from "react";
import { TESTNET_USDC_ISSUER, buildSep0007PayUri, stroopsToSep7Amount } from "@waybill/sdk/browser";
import type { InvoiceView } from "../api";
import { Qr } from "./Qr";
import { Badge, Button, CopyButton, short } from "./ui";

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
/** Placeholder for the sender: a `stellar keys` identity name (or address) on Testnet. */
export const CLI_ACCOUNT_PLACEHOLDER = "<YOUR_TESTNET_ACCOUNT>";
export const ACCOUNT_RE = /^[GC][A-Z2-7]{55}$/;

export type ReconcileMode = "simulate-external" | "already-sent";

/** SEP-0007 `web+stellar:pay` URI for an invoice's live amount. No memo, the W... address carries the invoice id. */
export function invoicePayUri(inv: InvoiceView, dueStroops: string): string {
  const usdc = inv.pay_symbol !== "XLM";
  return buildSep0007PayUri({
    destination: inv.muxedAddress,
    amount: stroopsToSep7Amount(dueStroops),
    assetCode: usdc ? inv.pay_symbol : undefined,
    assetIssuer: usdc ? TESTNET_USDC_ISSUER : undefined,
    networkPassphrase: TESTNET_PASSPHRASE,
    msg: `Waybill invoice #${inv.id}: ${inv.reference}`.slice(0, 300),
  });
}

/**
 * Memo-less `stellar` CLI transfer to the invoice's W... address: a SAC
 * `transfer` on the invoice's settlement token (XLM or USDC) for
 * `amountStroops`. `stellar` CLI 30 accepts a muxed `W...` destination.
 */
export function invoiceCliCommand(inv: Pick<InvoiceView, "pay_token" | "muxedAddress">, amountStroops: string, account: string = CLI_ACCOUNT_PLACEHOLDER): string {
  return [
    `stellar contract invoke --id ${inv.pay_token} --source-account ${account} \\`,
    `  --rpc-url ${TESTNET_RPC_URL} --network-passphrase "${TESTNET_PASSPHRASE}" \\`,
    `  --send=yes -- transfer --from ${account} --to ${inv.muxedAddress} --amount ${amountStroops}`,
  ].join("\n");
}

/**
 * External wallet checkout: SEP-0007 QR and deep link to the invoice's W...
 * address, a copyable `stellar` CLI transfer, plus reconciliation of the
 * plain transfer into the escrow.
 */
export function ExternalWalletPay({
  inv,
  dueStroops,
  externalAccount,
  busy,
  withinGuard,
  withinDemoCap = true,
  onReconcile,
}: {
  inv: InvoiceView;
  dueStroops: string;
  externalAccount: string | null;
  busy: string | null;
  withinGuard: boolean;
  /** False above the 50 EUR / 55 USD demo funding cap: the simulated external wallet will not pay. */
  withinDemoCap?: boolean;
  onReconcile: (mode: ReconcileMode, payer?: string) => void;
}) {
  const [sender, setSender] = useState("");
  let uri: string | null = null;
  let uriError: string | null = null;
  try {
    uri = invoicePayUri(inv, dueStroops);
  } catch (e) {
    uriError = e instanceof Error ? e.message : String(e);
  }
  const amount = uri ? stroopsToSep7Amount(dueStroops) : "0";
  const xlm = inv.pay_symbol === "XLM";
  const boundToOther = !!inv.payer && inv.payer !== externalAccount;
  const canSimulate = xlm && !boundToOther && !!externalAccount && withinDemoCap;
  const senderValid = ACCOUNT_RE.test(sender.trim());
  const canReconcileSent = !!inv.payer || senderValid;
  const cli = invoiceCliCommand(inv, dueStroops);

  return (
    <div className="rounded-lg border border-line p-4" data-testid="sep7-panel">
      {uriError || !uri ? (
        <p className="text-[13px] text-brick">Cannot build a payment URI: {uriError}</p>
      ) : (
        <>
          <div className="flex flex-wrap gap-4">
            <div className="shrink-0 rounded-lg border border-line p-1.5" data-testid="sep7-qr">
              <Qr value={uri} size={184} label="QR code of the SEP-0007 payment URI" />
            </div>
            <div className="min-w-0 flex-1 space-y-2">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Send exactly</p>
                <p className="num text-[24px] leading-tight font-bold" data-testid="sep7-amount">
                  {amount} {inv.pay_symbol}
                </p>
                <p className="num text-[11px] text-ink-faint">{dueStroops} stroops, live Reflector quote</p>
              </div>
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">To this CAP-84 W... address</p>
                <p className="mono text-[11px] break-all text-balance" data-testid="sep7-destination">
                  {inv.muxedAddress}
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
          <p className="mono mt-3 rounded-lg border border-line bg-paper px-3 py-2 text-[11px] text-ink-soft break-anywhere" data-testid="sep7-uri">
            {uri}
          </p>
          <p className="mt-2 text-[12px] text-ink-faint">
            The URI has no <span className="mono">memo</span> or <span className="mono">memo_type</span>: the W... address already encodes invoice #{inv.id}. Your
            wallet needs CAP-84 muxed contract destinations (a SAC transfer to W...). Once the transfer lands, reconciliation locks it into the escrow at the live FX
            rate.
          </p>
        </>
      )}

      <div className="mt-3 border-t border-line pt-3" data-testid="cli-panel">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Or send it with the stellar CLI (no memo)</p>
          <CopyButton text={cli} label="Copy CLI Command" testId="cli-copy" />
        </div>
        <pre className="mono mt-2 rounded-lg border border-line bg-paper px-3 py-2 text-[11px] whitespace-pre-wrap break-all text-ink-soft" data-testid="cli-command">
          {cli}
        </pre>
        <p className="mt-2 text-[12px] text-ink-faint">
          Replace <span className="mono">{CLI_ACCOUNT_PLACEHOLDER}</span> with a funded Testnet identity (for example from{" "}
          <span className="mono">stellar keys generate --fund</span>){xlm ? "" : ` that holds Testnet ${inv.pay_symbol} on a trustline to the Circle issuer`}. The amount is{" "}
          {dueStroops} stroops ({amount} {inv.pay_symbol}) at the live quote. After the transfer lands, click Reconcile Already-Sent Deposit to lock it into invoice #{inv.id};
          no memo is ever needed.
        </p>
        {!inv.payer && (
          <label className="mt-2 block text-[12px] font-semibold text-ink-soft">
            Sending account (G... or C...), so the arbiter can find your transfer
            <input
              className="mono mt-1 block w-full min-w-0 rounded-lg border border-line bg-white px-3 py-2 text-[12px] font-normal text-ink"
              value={sender}
              onChange={(e) => setSender(e.target.value.trim())}
              placeholder="GABC..."
              spellCheck={false}
              autoComplete="off"
              data-testid="cli-sender"
            />
          </label>
        )}
      </div>

      <div className="mt-3 flex flex-wrap gap-2 border-t border-line pt-3">
        <Button
          variant="forest"
          onClick={() => onReconcile("simulate-external")}
          busy={busy === "simulate-external"}
          disabled={!canSimulate || busy !== null || !withinGuard}
          testId="sep7-simulate"
        >
          Simulate External Wallet Transfer & Reconcile
        </Button>
        <Button
          variant="secondary"
          onClick={() => onReconcile("already-sent", inv.payer ? undefined : sender.trim())}
          busy={busy === "already-sent"}
          disabled={!canReconcileSent || busy !== null}
          testId="sep7-reconcile"
        >
          Reconcile Already-Sent Deposit
        </Button>
      </div>
      <ul className="mt-2 space-y-1 text-[12px] text-ink-faint">
        {canSimulate && externalAccount && (
          <li>
            No wallet extension needed: the server's Testnet external wallet <span className="mono">{short(externalAccount, 4, 4)}</span> sends a plain SAC transfer of{" "}
            {amount} XLM to the W... address with no memo, then the deposit is reconciled. The reconcile fee is sponsored.
          </li>
        )}
        {!xlm && <li>The demo external wallet only holds Testnet XLM; pay this {inv.pay_symbol} invoice from your own wallet.</li>}
        {xlm && !withinDemoCap && <li>The demo external wallet only pays invoices up to 50 EUR (55 USD); send this one from your own wallet or the CLI.</li>}
        {boundToOther && (
          <li>
            This invoice is bound to payer <span className="mono">{short(inv.payer!, 4, 4)}</span>, so only that wallet can send its deposit.
          </li>
        )}
        {inv.payer ? (
          <li>
            Reconcile Already-Sent Deposit: the escrow arbiter (an API key separate from the fee sponsor) first finds the payer's transfer event to this W... address, then signs{" "}
            <span className="mono">reconcile_direct_muxed_deposit</span> with that transfer's tx hash, which can be used once. The refund can only return to the bound payer.
          </li>
        ) : (
          <li>
            No payer is bound yet. Enter the account you sent from: only the escrow arbiter can lock a plain transfer into an invoice, and only after it checks the transfer
            event (sender, amount and this invoice's muxed id), so nobody else can claim the deposit or redirect its refund. That account becomes the payer and receives any
            refund.
          </li>
        )}
      </ul>
    </div>
  );
}
