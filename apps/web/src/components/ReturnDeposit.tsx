import { useState } from "react";
import { acceptedSymbols, fromE7 } from "@paidmark/sdk/browser";
import { ApiError, api, type InvoiceView } from "../api";
import { useAmount, useMode } from "../mode";
import { ACCOUNT_RE } from "./ExternalWalletPay";
import { Badge, Button, ErrorNote, TxLink, inputBase } from "./ui";

/** Nothing of this payer in that place; the next one may hold it. */
const EMPTY = new Set(["NothingToRefund", "PayerNotVerified", "TxAlreadyReconciled"]);

type Refunded = { refundedStroops: string; paySymbol: string; txHash: string };

/** The payer's own deposit address first; the shared W... address, through the arbiter, when that one is empty. */
async function returnDeposit(inv: InvoiceView, payer: string): Promise<Refunded> {
  const id = Number(inv.id);
  const tries = [() => api.refundBox(id, payer), ...acceptedSymbols(inv).map((symbol) => () => api.refundUnallocated(id, payer, symbol))];
  let last: unknown;
  for (const attempt of tries) {
    try {
      return await attempt();
    } catch (e) {
      if (!(e instanceof ApiError) || !EMPTY.has(e.code ?? "")) throw e;
      last = e;
    }
  }
  throw last;
}

/**
 * Way back for a transfer that reached one of the invoice's addresses but never
 * funded it: sent twice, sent too much, or sent after the invoice was closed.
 * The money can only go back to the account that sent it.
 */
export function ReturnDeposit({ inv }: { inv: InvoiceView }) {
  const plain = useMode().mode === "plain";
  const money = useAmount();
  const [sender, setSender] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Refunded | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      setDone(await returnDeposit(inv, sender));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="rounded-lg border border-line px-4 py-3 text-[13px]" data-testid="return-deposit">
      <summary className="cursor-pointer font-semibold select-none">
        {plain ? "Sent too much, or sent it twice? Get it back" : "Refund a stray deposit (refund_box, refund_unallocated_deposit)"}
      </summary>
      <p className="mt-2 text-[12px] text-ink-soft">
        {plain
          ? "Enter the account you paid with. Money that reached this invoice's address without paying it goes back to that account."
          : "refund_box empties this payer's deposit box once the invoice is not payable; it needs no signature and can only pay the payer. If the box is empty, the arbiter looks up SAC transfer events from this sender to the shared W... address (last 7 days) and refunds only what no invoice holds, only to that sender."}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          className={`${inputBase} min-w-0 flex-1 font-mono`}
          value={sender}
          onChange={(e) => setSender(e.target.value.trim())}
          placeholder="GABC..."
          aria-label="Account you paid with"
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
          {money(done.refundedStroops, 7)} {done.paySymbol}
          <TxLink hash={done.txHash} />
        </p>
      )}
    </details>
  );
}
