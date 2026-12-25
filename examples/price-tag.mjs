/**
 * Selling from your own page without a server that makes invoices.
 *
 *   SELLER_SECRET=S... node examples/price-tag.mjs "Brand sheet no. 7" 2
 *
 * prints a price tag, signed with your key. Put it into examples/locked-sale.html
 * as PRICE_TAG. The buyer's browser can read it and cannot change it: the
 * invoice is made from the signed tag, and its hash stands on the ledger.
 *
 * `soldAs` is the other half. Call it for every paid invoice before you
 * deliver: it reads the invoice from Stellar and compares it with your tag.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Keypair, PaidmarkStellar, STELLAR_TESTNET, scv, sellsAs, signPriceTag, tagLinkSecret } from "../packages/sdk/dist/index.js";

export function makeTag(seller, { escrow, name, amount, currency = "EUR", pay = "USDC", payTo = seller.publicKey(), notify = null, until = null }) {
  return signPriceTag({ networkPassphrase: STELLAR_TESTNET.networkPassphrase, escrow, payTo, name, currency, amount, pay, notify, until }, seller);
}

/** Null unless the invoice is paid and sells exactly this tag. Otherwise the secret of the buyer's link, which `makeParcel` needs. */
export async function soldAs(tag, invoiceId, chain = new PaidmarkStellar()) {
  const { value: invoice } = await chain.read(tag.escrow, "get_invoice", [scv.u64(invoiceId)]);
  if (invoice.status !== "Funded" || !(await sellsAs(tag, invoice))) return null;
  return tagLinkSecret(tag, invoiceId);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [name, amount] = process.argv.slice(2);
  if (!name || !amount || !process.env.SELLER_SECRET) throw new Error('usage: SELLER_SECRET=S... node examples/price-tag.mjs "<name>" <amount in EUR>');
  const { contracts } = JSON.parse(readFileSync(new URL("../deployments/testnet.json", import.meta.url), "utf8"));
  console.log(JSON.stringify(await makeTag(Keypair.fromSecret(process.env.SELLER_SECRET), { escrow: contracts.escrow.contractId, name, amount }), null, 2));
}
