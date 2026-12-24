import { useState } from "react";
import { sampleInvoice, readInvoiceFile, type EInvoice } from "../einvoice";
import { dayTime, pct } from "../format";
import { Button, ErrorNote, KV } from "./ui";

/** The seller drops the invoice their own software wrote, and the form below fills itself. */
export function EInvoiceDrop({ doc, onDoc, disabled }: { doc: EInvoice | null; onDoc: (doc: EInvoice | null) => void; disabled: boolean }) {
  const [over, setOver] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const take = async (file: File | undefined) => {
    if (!file || disabled) return;
    setReading(true);
    setError(null);
    try {
      onDoc(await readInvoiceFile(file));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setReading(false);
    }
  };

  if (doc) {
    return (
      <div className="rounded-lg border border-forest/30 bg-forest-wash p-4" data-testid="einvoice-read">
        <div className="flex items-start justify-between gap-3">
          <p className="min-w-0 text-[15px] font-bold break-anywhere">Invoice {doc.number}</p>
          <Button variant="ghost" disabled={disabled} onClick={() => onDoc(null)} testId="einvoice-remove">
            Remove
          </Button>
        </div>
        <KV k="To pay" v={`${doc.amount} ${doc.currency}`} />
        {doc.seller && <KV k="From" v={doc.seller} />}
        {doc.buyer && <KV k="To" v={doc.buyer} />}
        {doc.early && <KV k="Discount" v={`${pct(doc.early.bps)} until ${dayTime(doc.early.until)}`} />}
        {doc.dueAt !== null && <KV k="Due" v={dayTime(doc.dueAt)} />}
        {doc.notes.map((n) => (
          <p key={n} className="mt-2 text-[12px] text-ochre">
            {n}
          </p>
        ))}
        <p className="mt-2 text-[12px] text-ink-soft">
          Read on this device. Only the number, the amount, the dates and a fingerprint of the file go on the public ledger; the file and the names stay here. Send the invoice to your client as you always do.
        </p>
      </div>
    );
  }
  return (
    <div>
      <label
        className={`block cursor-pointer rounded-lg border-2 border-dashed p-5 text-center ${over ? "border-cobalt bg-white" : "border-line bg-paper"}`}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          void take(e.dataTransfer.files[0]);
        }}
        data-testid="einvoice-drop"
      >
        <span className="block text-[15px] font-bold">{reading ? "Reading your invoice..." : "Drop the invoice you already have"}</span>
        <span className="mt-1 block text-[12px] text-ink-soft">XRechnung, ZUGFeRD or Factur-X, as your accounting program saves it</span>
        <input
          type="file"
          accept=".xml,.pdf,application/xml,text/xml,application/pdf"
          className="sr-only"
          disabled={disabled || reading}
          onChange={(e) => {
            void take(e.target.files?.[0]);
            e.target.value = "";
          }}
          data-testid="einvoice-file"
        />
      </label>
      <p className="mt-1.5 text-[12px] text-ink-faint">
        None at hand?{" "}
        <button type="button" className="text-cobalt underline" disabled={disabled || reading} onClick={() => void take(sampleInvoice())} data-testid="einvoice-sample">
          Try it with a sample
        </button>{" "}
        or fill in the form.
      </p>
      <ErrorNote error={error} />
    </div>
  );
}
