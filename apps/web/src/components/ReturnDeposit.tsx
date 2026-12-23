import { useState } from "react";
import { fromE7 } from "@waybill/sdk/browser";
import { api, type InvoiceView } from "../api";
import { useMode } from "../mode";
import { ACCOUNT_RE } from "./ExternalWalletPay";
import { Badge, Button, ErrorNote, TxLink, inputBase } from "./ui";

type Refunded = Awaited<ReturnType<typeof api.refundUnallocated>>;

/**
 * Way back for a transfer that reached the invoice's W... address but never
 * funded it: sent twice, sent too much, or sent after the invoice was closed.
 * The money can only go back to the account that sent it.
 */
export function ReturnDeposit({ inv }: { inv: InvoiceView }) {
  const plain = useMode().mode === "plain";
  const [sender, setSender] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Refunded | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      setDone(await api.refundUnallocated(Number(inv.id), sender));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="rounded-lg border border-line px-4 py-3 text-[13px]" data-testid="return-deposit">
      <summary className="cursor-pointer font-semibold select-none">
        {plain ? "Sent too much, or sent it twice? Get it back" : "Refund an unallocated deposit (refund_unallocated_deposit)"}
      </summary>
      <p className="mt-2 text-[12px] text-ink-soft">
        {plain
          ? "Enter the account you paid from. Money that reached this invoice's address without paying it goes back to that account."
          : "The arbiter looks up SAC transfer events from this sender to the W... address (last 7 days) and refunds only what no invoice holds, only to that sender. Each transfer hash works once."}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          className={`${inputBase} min-w-0 flex-1 font-mono`}
          value={sender}
          onChange={(e) => setSender(e.target.value.trim())}
          placeholder="GABC..."
          aria-label="Account you sent from"
          spellCheck={false}
          autoComplete="off"
          data-testid="return-deposit-sender"
        />
        <Button variant="secondary" onClick={submit} busy={busy} disabled={busy || !ACCOUNT_RE.test(sender)} testId="return-deposit-button">
          Return my deposit
        </Button>
      </div>
      {error && (
        <div className="mt-2">
          <ErrorNote error={error} />
        </div>
      )}
      {done && (
        <p className="num mt-2 flex flex-wrap items-center gap-2 text-[12px]" data-testid="return-deposit-result">
          <Badge tone="forest">RETURNED</Badge>
          {fromE7(done.refundedStroops, 7)} {done.paySymbol}
          <TxLink hash={done.txHash} />
        </p>
      )}
    </details>
  );
}
