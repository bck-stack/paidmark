/**
 * The studio's side: a server that hands over the files of a milestone when it
 * hears that the milestone was paid. No dependencies.
 *
 *   SIGNING_SECRET=whsec_... node examples/webhook-receiver.mjs
 *
 * Three rules make it safe. Check the signature over the raw bytes. Remember
 * the event id, because a message can come twice. Answer 2xx only after the
 * work is on disk, because an acknowledged message is not sent again.
 *
 * `invoice.caught_up` comes instead of steps that the ledger's nodes had
 * already dropped after days without the API. It lists every milestone, so the
 * paid ones that were missed are handed over then.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export function signatureIsValid(secret, rawBody, header) {
  const given = Buffer.from(String(header ?? "").replace(/^sha256=/, ""), "hex");
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** `handOver(invoiceId, milestoneIndex)` runs once for every paid milestone, however often the message comes. */
export function createReceiver({ secret, file, handOver }) {
  let done;
  try {
    done = new Set(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    done = new Set();
  }
  return createServer((req, res) => {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(parts);
      if (!signatureIsValid(secret, raw, req.headers["x-paidmark-signature-256"])) return res.writeHead(401).end();
      const event = JSON.parse(raw.toString("utf8"));
      if (!done.has(event.id)) {
        const { invoiceId, milestone_index, milestones = [] } = event.data;
        const paid = event.type === "milestone.released" ? [milestone_index] : milestones.filter((m) => Number(m.payout_amount) > 0).map((m) => m.milestone_index);
        for (const m of paid) {
          if (done.has(`${invoiceId}/${m}`)) continue;
          handOver(invoiceId, m);
          done.add(`${invoiceId}/${m}`);
        }
        done.add(event.id);
        writeFileSync(`${file}.tmp`, JSON.stringify([...done]));
        renameSync(`${file}.tmp`, file);
      }
      res.writeHead(204).end();
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const secret = process.env.SIGNING_SECRET;
  if (!secret) throw new Error("set SIGNING_SECRET to the secret that came with the invoice");
  const port = Number(process.env.PORT ?? 4000);
  createReceiver({
    secret,
    file: "handled-events.json",
    handOver: (invoice, milestone) => console.log(`Invoice #${invoice}: milestone ${milestone + 1} is paid, sending its files`),
  }).listen(port, () => console.log(`Listening on http://localhost:${port}. Give the invoice the public https address of this server.`));
}
