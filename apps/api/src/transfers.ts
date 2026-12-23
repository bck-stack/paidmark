/**
 * Arbiter-side verification of direct `W...` deposits.
 *
 * `reconcile_direct_muxed_deposit` only accepts the escrow arbiter's
 * authorization, because the contract cannot see who sent a past SAC
 * transfer or which muxed id it carried. This API (the arbiter on Testnet)
 * only signs after it finds SAC `transfer` events from the claimed payer to
 * the escrow, tagged with this invoice's muxed id (CAP-67 events carry
 * `to_muxed_id` in the data map), adding up to the live quote, and passes
 * one of their tx hashes on-chain as the single-use `tx_ref`.
 */
import { scValToNative, scv, type WaybillStellar, type xdr } from "@waybill/sdk";

export interface ContractEventLike {
  topic: xdr.ScVal[];
  value: xdr.ScVal;
  txHash: string;
  ledger: number;
}

export interface ParsedTransfer {
  from: string;
  to: string;
  amount: bigint;
  toMuxedId: string | null;
  txHash: string;
  ledger: number;
}

const native = (v: xdr.ScVal | undefined): unknown => {
  if (!v) return undefined;
  try {
    return scValToNative(v);
  } catch {
    return undefined;
  }
};

/** Decodes a SAC `transfer` event; null for any other event. */
export function parseTransferEvent(e: ContractEventLike): ParsedTransfer | null {
  if (e.topic.length < 3 || native(e.topic[0]) !== "transfer") return null;
  const from = native(e.topic[1]);
  const to = native(e.topic[2]);
  if (typeof from !== "string" || typeof to !== "string") return null;
  const data = native(e.value);
  if (typeof data === "bigint") return { from, to, amount: data, toMuxedId: null, txHash: e.txHash, ledger: e.ledger };
  if (data && typeof data === "object") {
    const d = data as { amount?: unknown; to_muxed_id?: unknown };
    if (typeof d.amount !== "bigint") return null;
    const id = d.to_muxed_id;
    const toMuxedId = typeof id === "bigint" || typeof id === "number" || typeof id === "string" ? String(id) : null;
    return { from, to, amount: d.amount, toMuxedId, txHash: e.txHash, ledger: e.ledger };
  }
  return null;
}

/** Total sent by `from` to `escrow` for invoice `invoiceId`, and the tx hashes. */
export function sumInvoiceTransfers(
  events: ContractEventLike[],
  match: { from: string; escrow: string; invoiceId: number | string },
): { totalStroops: bigint; txHashes: string[] } {
  let total = 0n;
  const hashes = new Set<string>();
  for (const e of events) {
    const t = parseTransferEvent(e);
    if (!t || t.from !== match.from || t.to !== match.escrow || t.toMuxedId !== String(match.invoiceId)) continue;
    if (t.amount <= 0n) continue;
    total += t.amount;
    hashes.add(t.txHash);
  }
  return { totalStroops: total, txHashes: [...hashes] };
}

/** One verified transfer transaction: `from` sent `amountStroops` to the invoice's W... address. */
export interface InvoiceTransfer {
  txHash: string;
  ledger: number;
  amountStroops: bigint;
}

/** Per-transaction totals sent by `from` to `escrow` for invoice `invoiceId`, oldest first. */
export function groupInvoiceTransfers(
  events: ContractEventLike[],
  match: { from: string; escrow: string; invoiceId: number | string },
): InvoiceTransfer[] {
  const byTx = new Map<string, InvoiceTransfer>();
  for (const e of events) {
    const t = parseTransferEvent(e);
    if (!t || t.from !== match.from || t.to !== match.escrow || t.toMuxedId !== String(match.invoiceId) || t.amount <= 0n) continue;
    const row = byTx.get(t.txHash) ?? { txHash: t.txHash, ledger: t.ledger, amountStroops: 0n };
    row.amountStroops += t.amount;
    byTx.set(t.txHash, row);
  }
  return [...byTx.values()].sort((a, b) => a.ledger - b.ledger);
}

/**
 * Accounting for `refund_unallocated_deposit`, per payer and invoice:
 * what the payer sent to the invoice's W... address, minus what the
 * invoice locked from that payer, minus every earlier refund (each refunded
 * reference counts at its transfer's full amount, so the estimate can only
 * err towards refunding less).
 */
export function owedToPayer(input: {
  transfers: InvoiceTransfer[];
  /** `funded_amount` when the invoice is funded by this payer, else 0. */
  allocatedStroops: bigint;
  /** Transfer hashes whose `tx_ref` (or excess reference) was already spent by a refund. */
  refundedTxHashes: Set<string>;
}): { sentStroops: bigint; refundedUpperStroops: bigint; owedStroops: bigint } {
  const sent = input.transfers.reduce((a, t) => a + t.amountStroops, 0n);
  const refunded = input.transfers.filter((t) => input.refundedTxHashes.has(t.txHash)).reduce((a, t) => a + t.amountStroops, 0n);
  const owed = sent - input.allocatedStroops - refunded;
  return { sentStroops: sent, refundedUpperStroops: refunded, owedStroops: owed > 0n ? owed : 0n };
}

/** Testnet RPC keeps about 7 days of events; stay inside that window. */
const EVENT_WINDOW_LEDGERS = 100_000;
const PAGE = 200;
const MAX_PAGES = 10;

/** Reads SAC `transfer` events from `from` to `escrow` since `startLedger`. */
export async function readTransferEvents(
  chain: WaybillStellar,
  q: { token: string; from: string; escrow: string; startLedger: number },
): Promise<ContractEventLike[]> {
  const latest = await chain.server.getLatestLedger();
  const startLedger = Math.max(q.startLedger, latest.sequence - EVENT_WINDOW_LEDGERS, 1);
  const filters = [
    {
      type: "contract" as const,
      contractIds: [q.token],
      topics: [[scv.symbol("transfer").toXDR("base64"), scv.address(q.from).toXDR("base64"), scv.address(q.escrow).toXDR("base64"), "*"]],
    },
  ];
  const events: ContractEventLike[] = [];
  let page = await chain.server.getEvents({ filters, startLedger, limit: PAGE });
  for (let i = 0; ; i++) {
    events.push(...page.events);
    if (page.events.length < PAGE || i + 1 >= MAX_PAGES) break;
    page = await chain.server.getEvents({ filters, cursor: page.cursor, limit: PAGE });
  }
  return events;
}

/** Per-transaction transfers from `from` to the invoice's W... address. */
export async function listInvoiceTransfers(
  chain: WaybillStellar,
  q: { token: string; from: string; escrow: string; invoiceId: number; startLedger: number },
): Promise<InvoiceTransfer[]> {
  return groupInvoiceTransfers(await readTransferEvents(chain, q), q);
}

export async function findInvoiceTransfers(
  chain: WaybillStellar,
  q: { token: string; from: string; escrow: string; invoiceId: number; startLedger: number },
): Promise<{ totalStroops: bigint; txHashes: string[] }> {
  return sumInvoiceTransfers(await readTransferEvents(chain, q), q);
}
