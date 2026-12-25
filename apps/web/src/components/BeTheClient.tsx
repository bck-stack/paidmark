import { useState } from "react";
import { openOwnPasskeyInvoice, type PayAsset } from "../api";
import { useMode, withMode } from "../mode";
import type { WalletRecord } from "../wallet";
import { Button, ErrorNote, short } from "./ui";

export const BE_THE_CLIENT_TITLE = "Try with your own Passkey (Be the Client)";
export const OWN_INVOICE_LABEL: Record<PayAsset, string> = {
  USDC: "Create & Open 2 EUR -> USDC Invoice for My Passkey",
  EURC: "2 EUR -> EURC, one to one",
  XLM: "Create & Open 2 EUR -> XLM Invoice for My Passkey",
};

/**
 * "Be the Client" shortcut. Without a passkey in this browser it points to
 * tab 1; with one it creates a fresh 2 EUR Draft invoice bound to that
 * passkey (`payer = wallet.meta.accountAddress`) and opens its checkout,
 * where funding and every release are signed by the visitor's own key.
 */
export function BeTheClient({
  wallet,
  onCreatePasskey,
  createPasskeyHref,
  eurc = false,
  className = "",
}: {
  wallet: WalletRecord | null;
  /** In the studio: switch to tab 1. */
  onCreatePasskey?: () => void;
  /** Outside the studio (client checkout): link to tab 1. */
  createPasskeyHref?: string;
  /** Offer EURC as well: only while the demo has Testnet EURC to hand out. */
  eurc?: boolean;
  className?: string;
}) {
  const { mode } = useMode();
  const plain = mode === "plain";
  const [busy, setBusy] = useState<PayAsset | null>(null);
  const [error, setError] = useState<string | null>(null);

  const open = async (pay: PayAsset) => {
    if (!wallet) return;
    setBusy(pay);
    setError(null);
    try {
      const id = await openOwnPasskeyInvoice(pay, wallet.meta.accountAddress);
      window.location.assign(withMode(`/?invoice=${id}`, mode));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(null);
    }
  };

  const keyName = plain ? "face unlock, fingerprint or Windows Hello passkey (or an instant browser key)" : "Face ID / Windows Hello / WebCrypto passkey";
  const linkClass =
    "inline-flex items-center justify-center rounded-lg border border-cobalt bg-cobalt px-3.5 py-2 text-[13px] font-semibold text-white hover:bg-blue-800";

  return (
    <div className={`rounded-xl border border-cobalt/25 bg-cobalt-wash p-4 ${className}`} data-testid="be-the-client">
      <p className="text-[14px] font-bold text-cobalt" data-testid="be-the-client-title">
        {BE_THE_CLIENT_TITLE}
      </p>
      {wallet ? (
        <>
          <p className="mt-1 text-[13px] text-ink-soft" data-testid="be-the-client-note">
            {plain
              ? "Make a fresh 2 EUR invoice that your own passkey pays. On its checkout page click Pay with my Passkey (Gasless), then Approve & Release Milestone with My Passkey (0 XLM Fee). Every approval is signed on this device; no server holds your key."
              : `Creates a 2 EUR Draft invoice with payer = ${short(wallet.meta.accountAddress, 4, 4)} (your passkey account), then opens its checkout. deposit_for_invoice and each release_milestone are authorized by your account's __check_auth over a signature from this browser; the sponsor only fee-bumps.`}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="cobalt" onClick={() => open("USDC")} busy={busy === "USDC"} disabled={busy !== null} testId="be-client-usdc">
              {OWN_INVOICE_LABEL.USDC}
            </Button>
            {eurc && (
              <Button variant="secondary" onClick={() => open("EURC")} busy={busy === "EURC"} disabled={busy !== null} testId="be-client-eurc">
                {OWN_INVOICE_LABEL.EURC}
              </Button>
            )}
            <Button variant="secondary" onClick={() => open("XLM")} busy={busy === "XLM"} disabled={busy !== null} testId="be-client-xlm">
              {OWN_INVOICE_LABEL.XLM}
            </Button>
          </div>
          <ErrorNote error={error} />
        </>
      ) : (
        <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 text-[13px] text-ink-soft" data-testid="be-the-client-note">
            No passkey in this browser yet: create your {keyName} in tab 1 (one click, 0 XLM), then come back to pay and approve with it.
          </p>
          {onCreatePasskey ? (
            <Button variant="cobalt" onClick={onCreatePasskey} testId="be-client-create-passkey">
              Create my Passkey in Tab 1 -&gt;
            </Button>
          ) : createPasskeyHref ? (
            <a href={createPasskeyHref} className={linkClass} data-testid="be-client-create-passkey">
              Create my Passkey in Tab 1 -&gt;
            </a>
          ) : null}
        </div>
      )}
    </div>
  );
}
