import { useState } from "react";
import { fromE7 } from "@paidmark/sdk/browser";
import { api, type HeldShare, type InvoiceView } from "../api";
import { useAmount, useMode } from "../mode";
import { AddressLink, Button, ErrorNote, TxLink } from "./ui";

/** Shares that wait in the escrow because their recipient could not be paid; anyone may send them on. */
export function HeldShares({ inv, held, onPaid }: { inv: InvoiceView; held: HeldShare[] | undefined; onPaid: () => void }) {
  const plain = useMode().mode === "plain";
  const money = useAmount();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paid, setPaid] = useState<string | null>(null);
  if (!held?.length && !paid) return null;

  const claim = async (recipient: string) => {
    setBusy(recipient);
    setError(null);
    try {
      setPaid((await api.claimHeldShare(Number(inv.id), recipient)).txHash);
      onPaid();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-2 rounded-lg border border-ochre/40 bg-ochre-wash px-4 py-3 text-[13px]" data-testid="held-shares">
      {held?.map((h) => (
        <div key={h.recipient} className="flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 text-ink-soft">
            <span className="num font-semibold text-ink">
              {money(h.amount, 4)} {inv.pay_symbol}
            </span>{" "}
            waits for <AddressLink address={h.recipient} head={5} tail={4} />.{" "}
            {plain
              ? `That account cannot receive ${inv.pay_symbol} yet, so the escrow keeps its share. Everybody else was paid.`
              : "The token refused the transfer (no trustline, or frozen by the issuer). claim_held_share pays only this recipient and needs no signature."}
          </p>
          <Button variant="secondary" onClick={() => void claim(h.recipient)} busy={busy === h.recipient} disabled={busy !== null} testId="claim-held-share">
            Send it now
          </Button>
        </div>
      ))}
      {paid && (
        <p className="text-forest" data-testid="held-share-paid">
          Sent. <TxLink hash={paid} />
        </p>
      )}
      <ErrorNote error={error} />
    </div>
  );
}
