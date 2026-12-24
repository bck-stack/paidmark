import { useState } from "react";
import { toE7, type InvoiceJson } from "@paidmark/sdk/browser";
import { readInvoiceFile } from "../einvoice";
import { sha256Hex } from "../fileHash";
import { currencyLabel } from "../format";

/** What to tell a client who holds `file` and is asked to pay `inv`. */
export async function compareDocument(file: File, inv: Pick<InvoiceJson, "reference" | "invoice_amount_e7" | "invoice_currency" | "document">): Promise<{ ok: boolean; text: string }> {
  if ((await sha256Hex(file)) === inv.document) return { ok: true, text: `This page collects the payment for exactly this file, invoice ${inv.reference}.` };
  const other = "This is not the file the seller put on record. Ask them before you pay.";
  try {
    const mine = await readInvoiceFile(file);
    const same = mine.number.slice(0, 64) === inv.reference && toE7(mine.amount) === BigInt(inv.invoice_amount_e7) && mine.currency === currencyLabel(inv.invoice_currency);
    return { ok: false, text: same ? `${other} Number and amount are the same, but something else in it was changed.` : `${other} Yours is ${mine.number} over ${mine.amount} ${mine.currency}.` };
  } catch {
    return { ok: false, text: other };
  }
}

/** The client compares the invoice in their inbox with the one this payment is for. */
export function DocumentCheck({ inv }: { inv: InvoiceJson }) {
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  if (!inv.document) return null;
  return (
    <div className="rounded-lg border border-line bg-paper p-3 text-[13px]" data-testid="document-check">
      <label className="cursor-pointer font-semibold text-cobalt underline">
        Compare with the invoice you received
        <input
          type="file"
          accept=".xml,.pdf,application/xml,text/xml,application/pdf"
          className="sr-only"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void compareDocument(f, inv).then(setResult);
          }}
          data-testid="document-file"
        />
      </label>
      {result ? (
        <p className={`mt-1 font-semibold ${result.ok ? "text-forest" : "text-brick"}`} data-testid="document-result">
          {result.text}
        </p>
      ) : (
        <p className="mt-1 text-[12px] text-ink-soft">The seller attached invoice {inv.reference}. The check runs on this device.</p>
      )}
    </div>
  );
}
