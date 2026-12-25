#!/usr/bin/env node
/**
 * Proofs #28 to #33, #35 and #36: what the terms of an invoice do once they are on the ledger.
 *
 *   split   #28  The client disputes; both sides sign the same split, and the second signature pays it out.
 *   lapsed  #29  Nobody decides a dispute; after the deadline anyone settles it as the invoice says.
 *                The shortest deadline is one hour: the first run opens the dispute and
 *                writes the invoice number to .data/lapsed-dispute.json, a run after the deadline finishes it.
 *   token   #30  An invoice priced in EURC is paid in USDC at its own deposit address.
 *   dates   #31  The same terms, paid early (discount returned in that transaction) and late (fee added once).
 *   parcel  #32  A sealed file is delivered. The approval sets the money aside, the key goes on the
 *                ledger, the client's device opens the file, and only then the seller is paid.
 *   sealed  #33  Both sides seal a number nobody can read; when both are open and overlap, the middle is paid.
 *   cheat   #35  The seller hides one spoiled piece and keeps the key to itself. The client's device
 *                finds the piece, the contract opens it too and gives all the money back.
 *   nokey   #36  The seller never gives the key. After three days anyone sends the money back:
 *                the first run approves and writes .data/unopened-delivery.json, a later one finishes it.
 *
 * Usage: node scripts/prove-terms.mjs [split lapsed token dates parcel sealed cheat nokey]   (needs pnpm build and the deployer .env)
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  Keypair,
  PaidmarkStellar,
  bytesToHex,
  createSoftwarePasskey,
  explorerTx,
  friendbotFund,
  fromE7,
  hexToBytes,
  makeParcel,
  newOfferSalt,
  offerSeal,
  openParcel,
  packParcel,
  parcelHash,
  readContractEvents,
  scv,
  sha256HexOf,
  slipLedgerProblem,
  sigDataToJson,
  signWithSoftwarePasskey,
} from "../packages/sdk/dist/index.js";
import { ROOT, call, readDeployment, startApi, writeDeployment } from "./live-api.mjs";

const LAPSED_FILE = join(ROOT, ".data", "lapsed-dispute.json");
const UNOPENED_FILE = join(ROOT, ".data", "unopened-delivery.json");
/** What the sellers of the file proofs deliver. */
const ARTWORK = join(ROOT, "apps", "api", "assets", "demo-work", "work-1.png");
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
const reviewOf = async (id) => (await read(`/api/invoices/${id}`)).milestoneReview[0];
const chain = new PaidmarkStellar({ rpcUrl: readDeployment().rpcUrl });

/** The transaction that emitted `event` for this invoice. */
async function txWith(id, event, startLedger) {
  const { events } = await readContractEvents(chain.server, {
    filters: [{ type: "contract", contractIds: [health.contracts.escrow], topics: [[scv.symbol(event).toXDR("base64"), scv.u64(id).toXDR("base64"), "**"]] }],
    startLedger,
  });
  assert(events.length, `no ${event} event on #${id}`);
  return { txHash: events.at(-1).txHash };
}

/**
 * An invoice between two passkey accounts with a locked file: paid, delivered,
 * sent to the client in sealed form, and approved. `confirm` is a secret only
 * the client's device has; the payout waits for it.
 */
async function lockedFile(reference, { keyAt = "server", spoil } = {}) {
  const [client, seller] = [await account("client", true), await account("seller")];
  const created = await invoice(reference, { payer: client.address, splits: [{ recipient: seller.address, bps: 10_000 }] });
  const id = created.invoiceId;
  const funded = await payAs(client, id);
  const file = new Uint8Array(readFileSync(ARTWORK));
  const linkSecret = newOfferSalt();
  const parcel = await makeParcel({ escrow: health.contracts.escrow, invoice: id, milestone: 0, name: "north-quay-final-artwork.png", type: "image/png", file, linkSecret, keyAt, spoil });
  const delivered = await step(seller, id, "deliver", { fileHash: await parcelHash(parcel.slip), keyHash: parcel.slip.key, piecesRoot: parcel.slip.pieces });
  const sent = await fetch(`${api.base}/api/invoices/${id}/milestones/0/parcel`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: packParcel(parcel) });
  assert(sent.ok, `the server refused the delivery: ${await sent.clone().text()}`);

  // From here on only what the client can see.
  const link = { headers: { "x-paidmark-link": linkSecret } };
  const part = async (name) => new Uint8Array(await (await fetch(`${api.base}/api/invoices/${id}/milestones/0/parcel/${name}`, link)).arrayBuffer());
  const [sealed, leaves] = [await part("sealed"), await part("leaves")];
  const { slip } = (await (await fetch(`${api.base}/api/invoices/${id}/parcels`, link)).json()).parcels[0];
  const before = await reviewOf(id);
  const wrong = await slipLedgerProblem(slip, { fileHash: before.file_hash, keyHash: before.key_hash, piecesRoot: before.pieces_root });
  assert(wrong === null && before.file_key === null, `#${id}: ${wrong ?? "the key was on the ledger before the approval"}`);
  const secret = newOfferSalt();
  const confirmHash = await sha256HexOf(hexToBytes(secret));
  const approved = await post(`/api/invoices/${id}/release/submit`, await client.sign(await post(`/api/invoices/${id}/release/prepare`, { milestoneIndex: 0, confirmHash })));
  const aside = await reviewOf(id);
  assert(aside.awarded_at !== "0" && !aside.released, `#${id}: the approval of a locked file paid at once`);
  return { id, client, seller, parcel, slip, sealed, leaves, secret, file, created, txs: [["create_invoice", created], ["deposit_for_invoice", funded], ["mark_milestone_delivered", delivered], ["release_milestone, the money is set aside", approved]] };
}
/** Waits until the key of the file is on the ledger and returns the review. */
async function opened(id) {
  for (let i = 0; i < 40; i++) {
    const r = await reviewOf(id);
    if (r.file_key) return r;
    await sleep(1_500);
  }
  throw new Error(`the key of #${id} did not reach the ledger`);
}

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
    const openAt = `/api/invoices/${id}/milestones/0/open-offers`;
    const gives = await sealed(client, "client", 7000);
    const takes = await sealed(seller, "studio", 5000);
    const first = await post(openAt, takes.open);
    assert(first.opened === null, `#${id}: one number alone went on the ledger`);
    const { opened: last } = await post(openAt, gives.open);
    const { invoice: inv } = await read(`/api/invoices/${id}`);
    const total = BigInt(inv.funded_amount);
    const paid = total - BigInt(inv.refunded_amount);
    assert(last.settled && paid === (total * 6000n) / 10_000n, `#${id}: the seller got ${paid} of ${total}`);
    record(33, `paidmark-escrow.open_offers #${id}: the client sealed at most 70% for the seller, the seller at least 50%; with both seals on the ledger one transaction opened both numbers, so neither side saw the other's first, and paid the middle, ${fromE7(paid)} XLM (60%) to the seller and ${fromE7(inv.refunded_amount)} XLM back to the client`, last, {
      invoiceId: id,
      studioBps: 6000,
      ...related([...txs, ["seal_offer by the client", gives.tx], ["seal_offer by the seller", takes.tx]]),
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
    const { id, sealed, leaves, slip, secret, file, created, txs } = await lockedFile("Coffee label artwork (sealed file)");
    const review = await opened(id);
    const out = await openParcel(slip, leaves, sealed, review.file_key);
    assert(!out.bad && (await sha256HexOf(out.file)) === (await sha256HexOf(file)), `#${id}: the file did not open to what was delivered`);
    const settled = await post(`/api/invoices/${id}/milestones/0/settle`, { secret });
    const { invoice: inv } = await read(`/api/invoices/${id}`);
    assert(inv.status === "Completed", `#${id} is ${inv.status}`);
    record(32, `paidmark-escrow.settle_delivery #${id}: the client's approval set the money aside, the key went on the ledger, the client's device opened all ${leaves.length / 64} pieces of the sealed file (${file.length} bytes) with it, and only its confirmation released ${fromE7(inv.funded_amount)} XLM to the seller`, settled, {
      invoiceId: id,
      fileHash: review.file_hash,
      keyHash: review.key_hash,
      piecesRoot: review.pieces_root,
      openedFileSha256: slip.file,
      ...related([...txs, ["open_delivery, the key", await txWith(id, "delivery_opened", created.tx.ledger)]]),
    });
  },

  async cheat() {
    const { id, sealed, leaves, slip, parcel, client, created, txs } = await lockedFile("Coffee label artwork (spoiled piece)", { keyAt: "studio", spoil: 17 });
    const balance = () => chain.tokenBalance(readDeployment().references.nativeXlmSac, client.address);
    const poor = await balance();
    await post(`/api/invoices/${id}/milestones/0/parcel/key`, { keyHex: parcel.keyHex });
    const { file_key: key } = await opened(id);
    const { bad } = await openParcel(slip, leaves, sealed, key);
    assert(bad?.piece === 17, `#${id}: the spoiled piece was not found`);
    const b64 = (bytes) => Buffer.from(bytes).toString("base64");
    const proof = { piece: bad.piece, sealed: b64(bad.sealed), plainHash: bytesToHex(bad.plainHash), path: bad.path.map(bytesToHex) };
    const back = await post(`/api/invoices/${id}/milestones/0/bad-piece`, proof);
    const { invoice: inv } = await read(`/api/invoices/${id}`);
    const returned = (await balance()) - poor;
    assert(inv.status === "Refunded" && returned === BigInt(inv.funded_amount), `#${id} is ${inv.status}, ${returned} of ${inv.funded_amount} came back`);
    record(35, `paidmark-escrow.prove_bad_piece #${id}: the seller spoiled one of ${leaves.length / 64} pieces and kept the key to itself, so no server could notice; the client's device found piece ${bad.piece + 1}, the contract opened that piece itself, and all ${fromE7(returned)} XLM went back without anyone deciding`, back, {
      invoiceId: id,
      piece: bad.piece,
      pieces: leaves.length / 64,
      returnedStroops: String(returned),
      passkeyAuthEntries: 0,
      ...related([...txs, ["open_delivery, the key", await txWith(id, "delivery_opened", created.tx.ledger)]]),
    });
  },

  async nokey() {
    if (!existsSync(UNOPENED_FILE)) {
      const { id, client, txs } = await lockedFile("Coffee label artwork (no key)", { keyAt: "studio" });
      const readyAt = Number((await reviewOf(id)).award_ends_at);
      mkdirSync(join(ROOT, ".data"), { recursive: true });
      writeFileSync(UNOPENED_FILE, JSON.stringify({ id, client: client.address, readyAt, txs }));
      console.log(`#${id}: the money is set aside and the seller keeps silent. Run "node scripts/prove-terms.mjs nokey" again after ${new Date(readyAt * 1000).toISOString()}`);
      return;
    }
    const { id, client, readyAt, txs } = JSON.parse(readFileSync(UNOPENED_FILE, "utf8"));
    if (Date.now() / 1000 <= readyAt + 10) return console.log(`#${id} can be returned after ${new Date(readyAt * 1000).toISOString()}`);
    const stranger = Keypair.random();
    await friendbotFund(stranger.publicKey());
    const r = await chain.invoke({ source: stranger, contractId: health.contracts.escrow, method: "reclaim_unopened", args: [scv.u64(id), scv.u32(0)] });
    const { invoice: inv } = await read(`/api/invoices/${id}`);
    assert(inv.refunded_amount === inv.funded_amount, `#${id}: ${inv.refunded_amount} of ${inv.funded_amount} came back`);
    record(36, `paidmark-escrow.reclaim_unopened #${id}: the client approved a locked file and the seller never put its key on the ledger; after three days an unrelated account sent all ${fromE7(inv.refunded_amount)} XLM back to the client`, { txHash: r.hash, tx: { ...r, feeSponsoredStroops: r.feeChargedStroops } }, {
      invoiceId: id,
      payer: client,
      passkeyAuthEntries: 0,
      ...related(txs),
    });
    rmSync(UNOPENED_FILE);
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
