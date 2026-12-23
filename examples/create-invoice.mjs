/**
 * Issues an invoice and asks to be told about every step of it.
 *
 *   node examples/create-invoice.mjs https://your-studio.example/webhooks
 *
 * Without an address the demo studio on the payment page gets the events.
 * WAYBILL_API points the example at another server (default: the live one).
 */
import { pathToFileURL } from "node:url";

export async function createInvoice(api, { reference, amount, webhookUrl }) {
  const res = await fetch(`${api}/api/invoices/create`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      reference,
      currency: "EUR",
      amount,
      pay: "USDC",
      milestones: [
        { label: "First draft", bps: 4000 },
        { label: "Final files", bps: 6000 },
      ],
      webhookUrl,
    }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`${body.error}${body.issues ? `: ${body.issues.map((i) => `${i.path} ${i.message}`).join(", ")}` : ""}`);
  return { invoiceId: body.invoiceId, payPage: `${api}/?invoice=${body.invoiceId}`, signingSecret: body.webhook.signingSecret };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const api = process.env.WAYBILL_API ?? "https://waybill-pay.onrender.com";
  const r = await createInvoice(api, { reference: "Logo design", amount: "20", webhookUrl: process.argv[2] ?? "demo-studio" });
  console.log(`Invoice #${r.invoiceId}\nPay page        ${r.payPage}\nSigning secret  ${r.signingSecret}`);
}
