/**
 * Sells one file to one buyer from your own server.
 *
 *   node examples/sell-file.mjs ./artwork.zip 2      (needs pnpm build for the SDK)
 *
 * It creates an invoice, prints the buyer's link, waits for the payment into
 * escrow, locks the file with a key made for this buyer and delivers it. After
 * the approval that key goes on the ledger for everybody to read, so every sale
 * needs a new one: call `sell` once per buyer and never reuse a locked copy.
 *
 * The seller is an account with a key in this process, for Testnet. Keep the
 * key somewhere safe before you use more than one run of it.
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { bytesToHex, coverParcel, createSoftwarePasskey, cutFile, cutPng, hexToBytes, makeParcel, newLinkSecret, packParcel, parcelHash, sigDataToJson, signWithSoftwarePasskey } from "../packages/sdk/dist/index.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(url, body) {
  const res = await fetch(url, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const answer = await res.json();
  if (!res.ok) throw new Error(`${url}: ${answer.error}`);
  return answer;
}

/** An account for the seller, and a way to sign what the API prepares for it. */
export async function openSeller(api) {
  const passkey = await createSoftwarePasskey("paidmark.local");
  const { accountAddress } = await call(`${api}/api/passkey/deploy`, { credentialIdHex: bytesToHex(passkey.credentialId), publicKeyHex65: bytesToHex(passkey.publicKey), fundTestXlm: false, rpId: passkey.rpId });
  const sign = async (prep) => ({ requestId: prep.requestId, ...sigDataToJson(await signWithSoftwarePasskey(passkey, hexToBytes(prep.challengeHex32))) });
  return { address: accountAddress, sign };
}

export async function sell(api, seller, { file, name, type = "application/octet-stream", amount, onLink }) {
  const { invoiceId: id } = await call(`${api}/api/invoices/create`, {
    reference: name,
    currency: "EUR",
    amount,
    pay: "USDC",
    milestones: [{ label: name, bps: 10_000 }],
    splits: [{ recipient: seller.address, bps: 10_000 }],
  });
  // Only the buyer gets this link. Paidmark stores the file under a lock that needs it.
  const linkSecret = newLinkSecret();
  onLink?.(`${api}/?invoice=${id}#k=${linkSecret}`, id);

  const read = () => call(`${api}/api/invoices/${id}`);
  while ((await read()).invoice.status === "Draft") await sleep(3_000);

  const { contracts } = await call(`${api}/.well-known/paidmark.json`);
  // An ordinary PNG is cut into squares that are the picture itself. Anything else is cut like a file.
  const squares = cutPng(file);
  const samples = squares ?? cutFile(file, name);
  const parcel = await makeParcel({ escrow: contracts["paidmark-escrow"], invoice: id, milestone: 0, name, type: squares ? "image/png" : type, file, linkSecret, samples });
  // First the hashes on the ledger, signed by the seller. Then the locked file, of which the buyer may
  // open a few parts (text, sound, film, Office files and ZIP archives can be cut here).
  const prep = await call(`${api}/api/invoices/${id}/milestones/0/deliver/prepare`, { fileHash: await parcelHash(parcel.slip), keyHash: parcel.slip.key, piecesRoot: parcel.slip.pieces });
  const delivered = await call(`${api}/api/invoices/${id}/milestones/submit`, await seller.sign(prep));
  const sent = await fetch(`${api}/api/invoices/${id}/milestones/0/parcel`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: packParcel(await coverParcel(parcel, linkSecret)) });
  if (!sent.ok) throw new Error((await sent.json()).error);

  return {
    invoiceId: id,
    deliveredTx: delivered.txHash,
    /** Resolves when the buyer has approved, and the seller is paid. */
    async paid() {
      while ((await read()).invoice.status === "Funded") await sleep(3_000);
      return (await read()).invoice.status;
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [path, amount = "2"] = process.argv.slice(2);
  if (!path) throw new Error("usage: node examples/sell-file.mjs <file> [amount in EUR]");
  const api = process.env.PAIDMARK_API ?? "https://paidmark.onrender.com";
  const seller = await openSeller(api);
  console.log(`Seller account  ${seller.address}`);
  const sale = await sell(api, seller, { file: new Uint8Array(readFileSync(path)), name: basename(path), amount, onLink: (link) => console.log(`Buyer's link    ${link}\nWaiting for the payment into escrow...`) });
  console.log(`Delivered, locked. The buyer can look at it now.`);
  console.log(`Invoice #${sale.invoiceId} is ${await sale.paid()}.`);
}
