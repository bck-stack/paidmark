import { readContractEvents, scValToNative, type PaidmarkStellar } from "@paidmark/sdk";
import type { LedgerEvent } from "./delivery.js";

/** The escrow contract's own events since `startLedger`, decoded. Events without an invoice are left out. */
export async function readInvoiceEvents(chain: PaidmarkStellar, escrow: string, startLedger: number): Promise<{ events: LedgerEvent[]; from: number; scannedTo: number }> {
  const { events, from, scannedTo } = await readContractEvents(chain.server, { filters: [{ type: "contract", contractIds: [escrow] }], startLedger });
  const out: LedgerEvent[] = [];
  for (const e of events) {
    const name = scValToNative(e.topic[0]!) as unknown;
    const second = e.topic[1] ? (scValToNative(e.topic[1]) as unknown) : null;
    // Invoice ids are the only numbers among the escrow's topics.
    if (typeof name !== "string" || typeof second !== "bigint") continue;
    const data = scValToNative(e.value) as unknown;
    out.push({
      id: e.id,
      ledger: e.ledger,
      closedAt: e.ledgerClosedAt,
      txHash: e.txHash,
      name,
      invoiceId: Number(second),
      data: data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {},
    });
  }
  return { events: out, from, scannedTo };
}
