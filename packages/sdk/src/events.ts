import type { rpc } from "@stellar/stellar-sdk";

const PAGE = 200;
/** About 13 pages cover the whole window an RPC keeps; the rest is room for busy ledgers. */
const MAX_PAGES = 60;
/** Room for the ledgers that leave the RPC's window while a scan is on its way. */
const EDGE_LEDGERS = 20;

/** Ledger number inside an RPC event cursor (`<ledger << 32 | order>-<index>`). */
export function cursorLedger(cursor: string): number {
  return Number(BigInt(cursor.split("-")[0] || "0") >> 32n);
}

/**
 * Reads every matching contract event from `startLedger` to the newest ledger.
 *
 * One `getEvents` request looks at 10,000 ledgers at most, about 14 hours, and
 * answers with an empty page when nothing matched there. An empty or short page
 * is therefore not the end; the end is the cursor reaching the newest ledger.
 *
 * An RPC keeps about 7 days. `from` is the ledger the scan really began at: when
 * it is later than `startLedger`, the events between the two are gone from it.
 */
export async function readContractEvents(
  server: Pick<rpc.Server, "getEvents" | "getHealth">,
  q: { filters: rpc.Api.EventFilter[]; startLedger: number },
): Promise<{ events: rpc.Api.EventResponse[]; from: number; scannedTo: number }> {
  const health = await server.getHealth();
  const startLedger = Math.min(Math.max(q.startLedger, health.oldestLedger + EDGE_LEDGERS), health.latestLedger);
  const events: rpc.Api.EventResponse[] = [];
  let page = await server.getEvents({ filters: q.filters, startLedger, limit: PAGE });
  for (let i = 1; ; i++) {
    events.push(...page.events);
    const at = cursorLedger(page.cursor);
    if (at >= page.latestLedger) return { events, from: startLedger, scannedTo: page.latestLedger };
    if (i >= MAX_PAGES) return { events, from: startLedger, scannedTo: at };
    page = await server.getEvents({ filters: q.filters, cursor: page.cursor, limit: PAGE });
  }
}
