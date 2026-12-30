import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
// @ts-expect-error plain JavaScript example
import { createInvoice } from "../../../examples/create-invoice.mjs";
// @ts-expect-error plain JavaScript example
import { createReceiver } from "../../../examples/webhook-receiver.mjs";
import { createApp } from "../src/app.js";
import { DeliveryEngine, MemoryStore, makeSender, type LedgerEvent } from "../src/delivery.js";
import { signPayload } from "../src/webhooks.js";
import { listen, makeService } from "./helpers.js";

const stop: (() => void)[] = [];
afterEach(() => stop.splice(0).forEach((f) => f()));

it("the examples work together: issue, pay, lose the studio's server, hand the files over once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "receiver-"));
  stop.push(() => rmSync(dir, { recursive: true, force: true }));
  const ledger: LedgerEvent[] = [];
  const paid = (id: string, name: string, data = {}) => ledger.push({ id, name, data, ledger: 1, closedAt: "2026-12-24T10:00:00Z", txHash: "ab".repeat(32), invoiceId: 1026 });
  let port = 0;
  // The invoice names a public address; the test routes it to the receiver on this machine.
  const send = makeSender();
  const engine = new DeliveryEngine({
    store: new MemoryStore(),
    key: Buffer.from("k".repeat(32)),
    log: () => undefined,
    readEvents: async () => ({ events: ledger, scannedTo: 1 }),
    send: (url, headers, body) => (expect(url).toBe("https://studio.example.com/hooks"), send(`http://127.0.0.1:${port}/`, headers, body)),
  });
  const { server, base } = await listen(createApp(makeService(), { delivery: engine }));
  stop.push(() => (engine.close(), server.close()));

  const invoice = await createInvoice(base, { reference: "Logo design", amount: "20", webhookUrl: "https://studio.example.com/hooks" });
  expect(invoice).toMatchObject({ invoiceId: 1026, payPage: `${base}/?invoice=1026` });
  await expect(createInvoice(base, { reference: "Logo design", amount: "20", webhookUrl: "http://studio.example.com" })).rejects.toThrow("webhookUrl must start with https://");
  engine.close();

  const handed: string[] = [];
  const start = async () => {
    const r = createReceiver({ secret: invoice.signingSecret, file: join(dir, "done.json"), handOver: (i: number, m: number) => handed.push(`${i}/${m}`) }) as Server;
    await new Promise<void>((ok) => r.listen(port, "127.0.0.1", ok));
    port = (r.address() as AddressInfo).port;
    return () => new Promise((ok) => (r.closeAllConnections(), r.close(ok)));
  };
  let shut = await start();
  paid("e1", "invoice_funded");
  await engine.tick();
  await shut();

  paid("e2", "milestone_released", { milestone_index: 0 });
  await engine.tick();
  expect(engine.status(1026)!.events.at(-1)).toMatchObject({ attempts: 1, lastStatus: null, deliveredAt: null });
  expect(handed).toEqual([]);

  shut = await start();
  await engine.retry(1026);
  expect(handed).toEqual(["1026/0"]);

  // The state after a long gap names both paid milestones; only the missed one is new.
  const caughtUp = JSON.stringify({ id: "evt_gap", type: "invoice.caught_up", data: { invoiceId: 1026, milestones: [{ milestone_index: 0, payout_amount: "5" }, { milestone_index: 1, payout_amount: "5" }, { milestone_index: 2, payout_amount: "0" }, { milestone_index: 3, payout_amount: null }] } });
  const signed = { "X-Paidmark-Signature-256": signPayload(Buffer.from(invoice.signingSecret), caughtUp) };
  expect((await fetch(`http://127.0.0.1:${port}/`, { method: "POST", headers: signed, body: caughtUp })).status).toBe(204);
  expect(handed).toEqual(["1026/0", "1026/1"]);
  await shut();
  engine.close();
});
