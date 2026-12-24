/**
 * Dependency-free CAP-84 muxed contract address codec (`W...`), usable in
 * browsers. A muxed contract strkey encodes the 32-byte contract id followed
 * by the 8-byte big-endian `u64` id, with version byte `22 << 3` and a
 * CRC16-XModem checksum, exactly like `encodeMuxedContractAddress` in
 * `@stellar/stellar-sdk`. Tests cross-check both implementations.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const VERSION_CONTRACT = 2 << 3;
export const VERSION_MUXED_CONTRACT = 22 << 3;
const U64_MAX = (1n << 64n) - 1n;

function base32Encode(data: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const b of data) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

function base32Decode(s: string): Uint8Array {
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of s) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) throw new Error("invalid strkey character");
    buffer = ((buffer << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

export function crc16Xmodem(data: Uint8Array): number {
  let crc = 0;
  for (const b of data) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function encodeCheck(version: number, payload: Uint8Array): string {
  const body = new Uint8Array(1 + payload.length);
  body[0] = version;
  body.set(payload, 1);
  const crc = crc16Xmodem(body);
  const full = new Uint8Array(body.length + 2);
  full.set(body);
  full[body.length] = crc & 0xff;
  full[body.length + 1] = crc >> 8;
  return base32Encode(full);
}

function decodeCheck(version: number, strkey: string, payloadLen: number): Uint8Array {
  const raw = base32Decode(strkey);
  if (raw.length !== 1 + payloadLen + 2) throw new Error("invalid strkey length");
  if (raw[0] !== version) throw new Error("unexpected strkey version byte");
  const body = raw.subarray(0, raw.length - 2);
  const crc = crc16Xmodem(body);
  if (raw[raw.length - 2] !== (crc & 0xff) || raw[raw.length - 1] !== crc >> 8) {
    throw new Error("invalid strkey checksum");
  }
  if (encodeCheck(version, body.subarray(1)) !== strkey) throw new Error("non-canonical strkey");
  return Uint8Array.from(body.subarray(1));
}

export function decodeContractId(contractId: string): Uint8Array {
  return decodeCheck(VERSION_CONTRACT, contractId, 32);
}

export function encodeContractId(raw: Uint8Array): string {
  if (raw.length !== 32) throw new Error("contract id must be 32 bytes");
  return encodeCheck(VERSION_CONTRACT, raw);
}

function parseId(invoiceId: string | number | bigint): bigint {
  const s = String(invoiceId);
  if (!/^\d+$/.test(s)) throw new Error("invoice id must be a non-negative integer");
  const v = BigInt(s);
  if (v > U64_MAX) throw new Error("invoice id exceeds u64");
  return v;
}

/** Invoice id as the 8 big-endian bytes the contracts use. */
export function invoiceIdBytes(invoiceId: string | number | bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, parseId(invoiceId), false);
  return out;
}

/** `W...` address for `(contractId, invoiceId)`. */
export function encodeMuxedContractLocal(contractId: string, invoiceId: string | number | bigint): string {
  const contract = decodeContractId(contractId);
  const id = parseId(invoiceId);
  const payload = new Uint8Array(40);
  payload.set(contract, 0);
  new DataView(payload.buffer).setBigUint64(32, id, false);
  return encodeCheck(VERSION_MUXED_CONTRACT, payload);
}

/** Splits a `W...` address into its contract id and decimal invoice id. */
export function decodeMuxedContractLocal(wAddress: string): { contractId: string; invoiceId: string } {
  const payload = decodeCheck(VERSION_MUXED_CONTRACT, wAddress, 40);
  const id = new DataView(payload.buffer, payload.byteOffset).getBigUint64(32, false);
  return { contractId: encodeContractId(payload.subarray(0, 32)), invoiceId: id.toString() };
}

export function isMuxedContractAddress(s: string): boolean {
  try {
    decodeMuxedContractLocal(s);
    return true;
  } catch {
    return false;
  }
}

export const VERSION_ACCOUNT = 6 << 3;
const VERSION_SEED = 18 << 3;
export const VERSION_MUXED_ACCOUNT = 12 << 3;

function isStrKey(version: number, s: string, payloadLen: number): boolean {
  try {
    decodeCheck(version, s, payloadLen);
    return true;
  } catch {
    return false;
  }
}

/** Valid `G...` ed25519 account id (checksum verified, no Stellar SDK). */
export function isAccountIdLocal(s: string): boolean {
  return isStrKey(VERSION_ACCOUNT, s, 32);
}

/** Well-formed `S...` secret key (checksum verified). Says nothing about which account it belongs to. */
export function isSecretKeyLocal(s: string): boolean {
  return isStrKey(VERSION_SEED, s, 32);
}

/** The 32-byte ed25519 key of a `G...` account id. */
export function decodeAccountId(accountId: string): Uint8Array {
  return decodeCheck(VERSION_ACCOUNT, accountId, 32);
}

/** Valid `M...` muxed account (checksum verified). */
export function isMuxedAccountLocal(s: string): boolean {
  return isStrKey(VERSION_MUXED_ACCOUNT, s, 40);
}

/** Valid `C...` contract id (checksum verified). */
export function isContractIdLocal(s: string): boolean {
  return isStrKey(VERSION_CONTRACT, s, 32);
}
