/**
 * A price tag: what a seller asks for one thing, signed with the seller's
 * Stellar key. A shop page carries it, and the invoice is made from it, so a
 * buyer who changes the page cannot change the price. The invoice keeps the
 * hash of the tag on the ledger (`document`); the seller compares it before
 * delivering, and needs to trust neither the page nor Paidmark's server.
 *
 * The signature follows SEP-53, so a wallet extension can make it as well.
 */
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { base64Encode, base64UrlDecode, bytesToHex, concatBytes, sha256, utf8 } from "./bytes.js";
import { canonicalJson } from "./fingerprint.js";
import { CURRENCY_SYMBOL, toE7 } from "./fx.js";

export interface PriceTag {
  v: 1;
  networkPassphrase: string;
  /** Escrow contract the invoices are made in. */
  escrow: string;
  /** `G...` account whose key signed this. */
  seller: string;
  /** Where the money goes, a `G...` or `C...` account. */
  payTo: string;
  name: string;
  currency: "EUR" | "USD";
  /** Decimal, for example `"2"` or `"19.90"`. */
  amount: string;
  pay: "USDC" | "EURC" | "XLM";
  /** Webhook of the seller's server, or null. */
  notify: string | null;
  /** Unix seconds after which the price no longer counts, or null. */
  until: number | null;
  /** Base64 ed25519 signature. */
  signature: string;
}

const message = ({ signature: _, ...rest }: PriceTag | (Omit<PriceTag, "signature"> & { signature?: string })): string => `Paidmark price tag\n${canonicalJson(rest)}`;
const digest = async (text: string): Promise<Uint8Array> => sha256(concatBytes(utf8("Stellar Signed Message:\n"), utf8(text)));

/** The text a wallet signs with SEP-53 `signMessage`. */
export const priceTagMessage = (tag: Omit<PriceTag, "signature">): string => message(tag);

export async function signPriceTag(tag: Omit<PriceTag, "v" | "seller" | "signature">, seller: Keypair): Promise<PriceTag> {
  const body = { v: 1 as const, ...tag, seller: seller.publicKey() };
  return { ...body, signature: base64Encode(new Uint8Array(seller.sign(Buffer.from(await digest(message(body)))))) };
}

/** Why a tag cannot be used, or null. */
export async function priceTagProblem(tag: PriceTag, here: { networkPassphrase: string; escrow: string }, now = Date.now() / 1000): Promise<string | null> {
  if (tag.v !== 1 || tag.networkPassphrase !== here.networkPassphrase || tag.escrow !== here.escrow) return "this price tag was made for another contract";
  if (!StrKey.isValidEd25519PublicKey(tag.seller)) return "this price tag names no seller";
  let right = false;
  try {
    right = Keypair.fromPublicKey(tag.seller).verify(Buffer.from(await digest(message(tag))), Buffer.from(base64UrlDecode(tag.signature)));
  } catch {
    // A signature of another length.
  }
  if (!right) return "this price tag was changed after the seller signed it";
  return tag.until !== null && now > tag.until ? "this price is no longer valid" : null;
}

/** SHA-256 of the signed tag, 64 hex characters: the `document` of its invoices. */
export const priceTagHash = async (tag: PriceTag): Promise<string> => bytesToHex(await sha256(utf8(canonicalJson(tag))));

interface SoldInvoice {
  document: string | null;
  reference: string;
  invoice_currency: string;
  invoice_amount_e7: string | number | bigint;
  splits: { recipient: string; bps: number }[];
}

/** Whether an invoice read from the ledger sells exactly this, at this price, to this account. */
export async function sellsAs(tag: PriceTag, invoice: SoldInvoice): Promise<boolean> {
  return (
    invoice.document === (await priceTagHash(tag)) &&
    invoice.reference === tag.name &&
    invoice.invoice_currency === CURRENCY_SYMBOL[tag.currency] &&
    BigInt(invoice.invoice_amount_e7) === toE7(tag.amount) &&
    invoice.splits.length === 1 &&
    invoice.splits[0]!.recipient === tag.payTo
  );
}

/** The secret of the buyer's link. The page of a shop is public, and so is the locked look at what it sells. */
export async function tagLinkSecret(tag: PriceTag, invoice: number): Promise<string> {
  return bytesToHex(await sha256(utf8(`${await priceTagHash(tag)}.${invoice}`))).slice(0, 32);
}
