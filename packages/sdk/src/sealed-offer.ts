import { bytesToHex, hexToBytes, randomBytes } from "./bytes.js";
import { sha256HexOf } from "./parcel.js";

/** One side's sealed offer: the furthest it would go, and the salt that hides it. */
export interface SealedOffer {
  invoice: number;
  milestone: number;
  side: "client" | "studio";
  /** The studio's part in basis points: the most the client gives, or the least the studio takes. */
  studioBps: number;
  saltHex: string;
}

export const newOfferSalt = (): string => bytesToHex(randomBytes(32));

/**
 * The hash `seal_offer` takes: SHA-256 over invoice id (8 bytes), milestone
 * index (4), side (1 for the client, 0 for the studio), split (4) and salt
 * (32), big endian.
 */
export function offerSeal(o: SealedOffer): Promise<string> {
  const salt = hexToBytes(o.saltHex);
  if (salt.length !== 32) throw new Error("the salt of a sealed offer has 32 bytes");
  const b = new Uint8Array(49);
  const v = new DataView(b.buffer);
  v.setBigUint64(0, BigInt(o.invoice));
  v.setUint32(8, o.milestone);
  v.setUint8(12, o.side === "client" ? 1 : 0);
  v.setUint32(13, o.studioBps);
  b.set(salt, 17);
  return sha256HexOf(b);
}
