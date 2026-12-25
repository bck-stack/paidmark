#!/usr/bin/env node
/**
 * Proofs #28 to #33: what the terms of an invoice do once they are on the ledger.
 *
 *   split   #28  The client disputes; both sides sign the same split, and the second signature pays it out.
 *   lapsed  #29  Nobody decides a dispute; after the deadline anyone settles it as the invoice says.
 *                The shortest deadline is one hour: the first run opens the dispute and
 *                writes the invoice number to .data/lapsed-dispute.json, a run after the deadline finishes it.
 *   token   #30  An invoice priced in EURC is paid in USDC at its own deposit address.
 *   dates   #31  The same terms, paid early (discount returned in that transaction) and late (fee added once).
 *   parcel  #32  A sealed file is delivered; the payment puts its key on the ledger and the key opens it.
 *
 *   sealed  #33  Both sides seal a number nobody can read; when both are open and overlap, the middle is paid.
 *
 * Usage: node scripts/prove-terms.mjs [split lapsed token dates parcel sealed]   (needs pnpm build and the deployer .env)
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  bytesToHex,
  createSoftwarePasskey,
  explorerTx,
  fromE7,
  hexToBytes,
  newOfferSalt,
  offerSeal,
  openSealed,
  parcelProblem,
  sha256HexOf,
  sigDataToJson,
  signWithSoftwarePasskey,
} from "../packages/sdk/dist/index.js";
import { ROOT, call, readDeployment, startApi, writeDeployment } from "./live-api.mjs";

/** The demo studio's client link holds no secret (apps/api/src/demo-work.ts). */
const DEMO_LINK = "open-demo-delivery-for-everyone";
const LAPSED_FILE = join(ROOT, ".data", "lapsed-dispute.json");
const assert = (ok, message) => {
  if (!ok) throw new Error(message);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const api = await startApi();
const post = (path, body = {}) => call(api.base, "POST", path, body);
const read = (path) => call(api.base, "GET", path);
const health = await read("/api/health");

async function account(name, fundTestXlm = false) {
  const passkey = await createSoftwarePasskey("paidmark.local");
  const { accountAddress } = await post("/api/passkey/deploy", { credentialIdHex: bytesToHex(passkey.credentialId), publicKeyHex65: bytesToHex(passkey.publicKey), fundTestXlm, rpId: passkey.rpId });
  console.log(`${name}: ${accountAddress}`);
  const sign = async (prep) => ({ requestId: prep.requestId, ...sigDataToJson(await signWithSoftwarePasskey(passkey, hexToBytes(prep.challengeHex32))) });
  return { address: accountAddress, sign };
}

const invoice = (reference, extra) => post("/api/invoices/create", { reference, currency: "EUR", amount: "2", pay: "XLM", milestones: [{ label: "Final files", bps: 10_000 }], ...extra });
const payAs = async (who, id) => post(`/api/invoices/${id}/fund/submit`, await who.sign(await post(`/api/invoices/${id}/fund/prepare`, { payer: who.address })));
const step = async (who, id, action, body) => post(`/api/invoices/${id}/milestones/submit`, await who.sign(await post(`/api/invoices/${id}/milestones/0/${action}/prepare`, body)));

function record(number, title, r, extra) {
  const dep = readDeployment();
  dep.proofs = [
    ...dep.proofs.filter((p) => p.step !== number),
    {
      step: number,
      title,
      txHash: r.txHash,
      ledger: r.tx.ledger,
      explorerUrl: explorerTx(r.txHash),
      cpuInstructions: r.tx.cpuInstructions,
      ...(r.tx.checkAuthCpuInstructions ? { checkAuthCpuInstructions: r.tx.checkAuthCpuInstructions } : {}),
      feeChargedStroops: r.tx.feeSponsoredStroops,
      feeBumped: r.tx.feeBumped,
      feeSource: r.tx.feeSource,
      innerSource: health.channelPublicKey,
      contract: "paidmark-escrow",
      ...extra,
    },
  ].sort((a, b) => a.step - b.step);
  writeDeployment(dep);
  console.log(`recorded Proof #${number}: ${title}`);
}
const related = (list) => ({ relatedTxs: list.map(([label, r]) => ({ label, txHash: r.txHash })) });

/** An invoice between two passkey accounts, paid, delivered and disputed. */
async function disputed(reference, terms) {
  const [client, seller] = [await account("client", true), await account("seller")];
  const created = await invoice(reference, { payer: client.address, splits: [{ recipient: seller.address, bps: 10_000 }], ...terms });
  const id = created.invoiceId;
  const funded = await payAs(client, id);
  const delivered = await step(seller, id, "deliver", { fileHash: await sha256HexOf(new TextEncoder().encode(reference)) });
  const objected = await step(client, id, "dispute");
  return { id, client, seller, txs: [["create_invoice", created], ["deposit_for_invoice", funded], ["mark_milestone_delivered", delivered], ["dispute_milestone", objected]] };
}

const proofs = {
  async split() {
    const { id, client, seller, txs } = await disputed("Logo design (agreed split)", {});
    const offer = await step(client, id, "offer", { side: "client", studioBps: 6000 });
    const agreed = await step(seller, id, "offer", { side: "studio", studioBps: 6000 });
    const { invoice: inv } = await read(`/api/invoices/${id}`);
    const total = BigInt(inv.funded_amount);
    const paid = total - BigInt(inv.refunded_amount);
    assert(inv.arbiter === null, `#${id} names an arbiter`);
    assert(paid === (total * 6000n) / 10_000n, `#${id}: the seller got ${paid} of ${total}`);
    record(28, `paidmark-escrow.offer_split #${id}: client and seller, two passkey accounts, signed the same split of a disputed milestone; ${fromE7(paid)} XLM (60%) went to the seller and ${fromE7(inv.refunded_amount)} XLM back to the client, and no third party took part`, agreed, {
      invoiceId: id,
      studioBps: 6000,
      ...related([...txs, ["offer_split by the client", offer]]),
    });
  },

  async sealed() {
    const { id, client, seller, txs } = await disputed("Logo design (sealed offers)", {});
    const sealed = async (who, side, studioBps) => {
      const saltHex = newOfferSalt();
      const seal = await offerSeal({ invoice: id, milestone: 0, side, studioBps, saltHex });
      return { tx: await step(who, id, "seal", { side, seal }), open: { side, studioBps, salt: saltHex } };
    };
    const openAt = `/api/invoices/${id}/milestones/0/open-offer`;
    const gives = await sealed(client, "client", 7000);
    const takes = await sealed(seller, "studio", 5000);
    const first = await post(openAt, takes.open);
    assert(!first.settled, `#${id}: one open number moved money`);
    const last = await post(openAt, gives.open);
    const { invoice: inv } = await read(`/api/invoices/${id}`);
    const total = BigInt(inv.funded_amount);
    const paid = total - BigInt(inv.refunded_amount);
    assert(last.settled && paid === (total * 6000n) / 10_000n, `#${id}: the seller got ${paid} of ${total}`);
    record(33, `paidmark-escrow.open_offer #${id}: the client sealed at most 70% for the seller, the seller at least 50%; each number was opened only after both seals were on the ledger, and the second opening paid the middle, ${fromE7(paid)} XLM (60%) to the seller and ${fromE7(inv.refunded_amount)} XLM back to the client`, last, {
      invoiceId: id,
      studioBps: 6000,
      ...related([...txs, ["seal_offer by the client", gives.tx], ["seal_offer by the seller", takes.tx], ["open_offer of the seller", first]]),
    });
  },

  async lapsed() {
    if (!existsSync(LAPSED_FILE)) {
      const { id, txs } = await disputed("Logo design (no decision)", { decisionHours: 1, undecidedBps: 7000 });
      const early = await fetch(`${api.base}/api/invoices/${id}/settle-dispute`, { method: "POST" });
      assert(early.status === 422, `settle_lapsed_dispute before the deadline answered ${early.status}, expected 422`);
      const { milestoneReview } = await read(`/api/invoices/${id}`);
      mkdirSync(join(ROOT, ".data"), { recursive: true });
      writeFileSync(LAPSED_FILE, JSON.stringify({ id, readyAt: Number(milestoneReview[0].dispute_timeout_at), txs }));
      console.log(`#${id} is disputed; settling it now was refused. Run "node scripts/prove-terms.mjs lapsed" again after ${new Date(Number(milestoneReview[0].dispute_timeout_at) * 1000).toISOString()}`);
      return;
    }
    const { id, readyAt, txs } = JSON.parse(readFileSync(LAPSED_FILE, "utf8"));
    if (Date.now() / 1000 <= readyAt + 10) return console.log(`#${id} can be settled after ${new Date(readyAt * 1000).toISOString()}`);
    const settled = await post(`/api/invoices/${id}/settle-dispute`);
    const { invoice: inv } = await read(`/api/invoices/${id}`);
    const paid = BigInt(inv.funded_amount) - BigInt(inv.refunded_amount);
    assert(paid === (BigInt(inv.funded_amount) * 7000n) / 10_000n, `#${id}: the seller got ${paid} of ${inv.funded_amount}`);
    record(29, `paidmark-escrow.settle_lapsed_dispute #${id}: nobody decided within the hour that the invoice allows, so an unrelated account settled the dispute by the invoice's own rule: ${fromE7(paid)} XLM (70%) to the seller, ${fromE7(inv.refunded_amount)} XLM back to the client`, settled, {
      invoiceId: id,
      passkeyAuthEntries: 0,
      undecidedBps: 7000,
      ...related(txs),
    });
    rmSync(LAPSED_FILE);
  },

  async token() {
    const created = await invoice("Logo design (EURC or USDC)", { pay: "EURC", alsoAccept: ["USDC"], webhookUrl: "demo-studio" });
    const id = created.invoiceId;
    const funded = await post(`/api/invoices/${id}/fund-demo`, { pay: "USDC" });
    const { invoice: inv } = await read(`/api/invoices/${id}`);
    assert(inv.status === "Funded" && inv.pay_symbol === "USDC" && inv.muxedAddress === created.muxedAddress, `#${id} is ${inv.status} in ${inv.pay_symbol}`);
    record(30, `paidmark-escrow.deposit_for_invoice #${id}: an invoice priced at 2.0000000 EURC, paid with ${fromE7(funded.fundedStroops)} USDC at the same deposit address; the client chose the token, the rate came from the live oracle`, funded, {
      invoiceId: id,
      muxedAddress: created.muxedAddress,
      settlementAsset: "USDC",
      amountStroops: funded.fundedStroops,
      ...related([["create_invoice", created]]),
    });
  },

  async dates() {
    // A due date of one minute, so the late payment can be shown in the same run.
    const terms = { pay: "EURC", alsoAccept: [], slippageBps: 0, earlyBps: 200, lateBps: 500, splits: undefined };
    const [inTime, late] = [await invoice("Logo design (paid early)", { ...terms, earlyDays: 7, dueDays: 14 }), await invoice("Logo design (paid late)", { ...terms, earlyDays: undefined, earlyBps: undefined, dueDays: 1 / 1440 })];
    const paidEarly = await post(`/api/invoices/${inTime.invoiceId}/fund-demo`);
    const a = (await read(`/api/invoices/${inTime.invoiceId}`)).invoice;
    assert(BigInt(a.funded_amount) + BigInt(a.discount_amount) === 20_000_000n && BigInt(a.discount_amount) === 400_000n, `paid early: ${a.funded_amount} kept, ${a.discount_amount} returned`);
    const wait = Number((await read(`/api/invoices/${late.invoiceId}`)).invoice.dates.due_ts) * 1000 - Date.now();
    if (wait > 0) await sleep(wait + 12_000);
    const paidLate = await post(`/api/invoices/${late.invoiceId}/fund-demo`);
    const b = (await read(`/api/invoices/${late.invoiceId}`)).invoice;
    assert(BigInt(b.funded_amount) === 21_000_000n, `paid late: ${b.funded_amount}`);
    record(31, `paidmark-escrow.deposit_for_invoice #${inTime.invoiceId}: paid within the discount days, 0.0400000 of 2.0000000 EURC went back to the client in the payment itself; #${late.invoiceId}, paid after its due date, cost 2.1000000 EURC with the 5% late fee it names`, paidEarly, {
      invoiceId: inTime.invoiceId,
      settlementAsset: "EURC",
      discountStroops: a.discount_amount,
      lateInvoiceId: late.invoiceId,
      ...related([["create_invoice", inTime], ["create_invoice (late)", late], ["deposit_for_invoice (late)", paidLate]]),
    });
  },

  async parcel() {
    const created = await invoice("Coffee label artwork (sealed file)", { webhookUrl: "demo-studio" });
    const id = created.invoiceId;
    const funded = await post(`/api/invoices/${id}/fund-demo`);
    const link = { headers: { "x-paidmark-link": DEMO_LINK } };
    const json = async (path) => (await fetch(`${api.base}/api/invoices/${id}${path}`, link)).json();
    let parcel;
    for (let i = 0; i < 30 && !parcel; i++) {
      await sleep(1_500);
      parcel = (await json("/parcels")).parcels?.[0];
    }
    assert(parcel, `the studio delivered nothing on #${id}`);
    const before = (await read(`/api/invoices/${id}`)).milestoneReview[0];
    const sealed = new Uint8Array(await (await fetch(`${api.base}/api/invoices/${id}/milestones/0/parcel/sealed`, link)).arrayBuffer());
    const refused = await fetch(`${api.base}/api/invoices/${id}/milestones/0/parcel/key`, link);
    assert(!refused.ok && before.file_key === null, "the key was available before the payment");
    const released = await post(`/api/invoices/${id}/release`, { milestoneIndex: 0, mode: "demo" });
    const after = (await read(`/api/invoices/${id}`)).milestoneReview[0];
    assert(after.file_key && (await sha256HexOf(hexToBytes(after.file_key))) === before.key_hash, "the key on the ledger does not match its hash");
    const file = await openSealed(sealed, after.file_key);
    assert((await sha256HexOf(file)) === parcel.slip.file, "the opened file is not the one the delivery names");
    record(32, `paidmark-escrow.release_milestone #${id}: the approval carried the key to the delivered file, so the payment and the opening of the file are one transaction; the sealed file downloaded before it opened with the key read from the ledger (${file.length} bytes, SHA-256 as delivered)`, released, {
      invoiceId: id,
      fileHash: before.file_hash,
      keyHash: before.key_hash,
      openedFileSha256: parcel.slip.file,
      ...related([["create_invoice", created], ["deposit_for_invoice", funded]]),
    });
  },
};

try {
  const wanted = process.argv.slice(2);
  for (const name of wanted.length ? wanted : Object.keys(proofs)) {
    assert(proofs[name], `unknown proof "${name}"; there are ${Object.keys(proofs).join(", ")}`);
    await proofs[name]();
  }
} catch (e) {
  console.error(`FAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  api.stop();
}
