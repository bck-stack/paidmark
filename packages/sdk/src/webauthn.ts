/**
 * WebAuthn ES256 (P-256) passkeys for Soroban `secp256r1_verify`.
 *
 * Soroban's host only accepts 64-byte `r || s` signatures with low-S
 * normalization (`s <= n / 2`). Browser authenticators return ASN.1 DER and
 * WebCrypto returns raw `r || s` that may be high-S, so every signature goes
 * through `derToCompactLowS` or `normalizeLowS` before it reaches the chain.
 *
 * This module has no Node or Stellar SDK imports so it can ship to browsers.
 */
import {
  base64UrlDecode,
  base64UrlEncode,
  bytesToHex,
  concatBytes,
  hexToBytes,
  randomBytes,
  sha256,
  utf8,
} from "./bytes.js";

/** P-256 curve order. */
export const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
export const P256_HALF_N = P256_N >> 1n;

/** A WebAuthn assertion in the shape `WebAuthnSigData` expects on-chain. */
export interface WebAuthnSigData {
  signature: Uint8Array;
  authenticatorData: Uint8Array;
  clientDataJson: Uint8Array;
}

export interface PasskeyPublicInfo {
  kind: "browser" | "software";
  credentialId: Uint8Array;
  publicKey: Uint8Array;
  rpId: string;
  /** The device checked a face, a finger or a PIN when it made the key. */
  userVerified?: boolean;
}

export interface SoftwarePasskey extends PasskeyPublicInfo {
  kind: "software";
  privateKey: CryptoKey;
}

export interface ExportedSoftwarePasskey {
  credentialIdHex: string;
  publicKeyHex: string;
  rpId: string;
  privateJwk: JsonWebKey;
}

function bigFromBytes(b: Uint8Array): bigint {
  return b.length === 0 ? 0n : BigInt("0x" + bytesToHex(b));
}

function bigTo32(v: bigint): Uint8Array {
  const hex = v.toString(16).padStart(64, "0");
  if (hex.length > 64) throw new Error("scalar does not fit in 32 bytes");
  return hexToBytes(hex);
}

/** True when the 64-byte signature's `s` is at most `n / 2`. */
export function isLowS(sig64: Uint8Array): boolean {
  if (sig64.length !== 64) throw new Error("signature must be 64 bytes");
  return bigFromBytes(sig64.subarray(32)) <= P256_HALF_N;
}

/** Normalizes a raw 64-byte `r || s` signature to low-S. */
export function normalizeLowS(sig64: Uint8Array): Uint8Array {
  if (sig64.length !== 64) throw new Error("signature must be 64 bytes");
  const r = bigFromBytes(sig64.subarray(0, 32));
  let s = bigFromBytes(sig64.subarray(32));
  if (r <= 0n || r >= P256_N || s <= 0n || s >= P256_N) {
    throw new Error("signature scalar out of range");
  }
  if (s > P256_HALF_N) s = P256_N - s;
  return concatBytes(bigTo32(r), bigTo32(s));
}

/** Returns the high-S twin of a signature. Used by negative tests. */
export function toHighS(sig64: Uint8Array): Uint8Array {
  const low = normalizeLowS(sig64);
  const s = bigFromBytes(low.subarray(32));
  return concatBytes(low.subarray(0, 32), bigTo32(P256_N - s));
}

function readDerLength(der: Uint8Array, pos: number): [number, number] {
  const first = der[pos];
  if (first === undefined) throw new Error("truncated DER");
  if (first < 0x80) return [first, pos + 1];
  const count = first & 0x7f;
  if (count === 0 || count > 2) throw new Error("unsupported DER length");
  let len = 0;
  for (let i = 0; i < count; i++) {
    const b = der[pos + 1 + i];
    if (b === undefined) throw new Error("truncated DER");
    len = (len << 8) | b;
  }
  return [len, pos + 1 + count];
}

function readDerInteger(der: Uint8Array, pos: number): [bigint, number] {
  if (der[pos] !== 0x02) throw new Error("expected DER INTEGER");
  const [len, start] = readDerLength(der, pos + 1);
  const end = start + len;
  if (len === 0 || end > der.length) throw new Error("bad DER INTEGER length");
  return [bigFromBytes(der.subarray(start, end)), end];
}

/**
 * Converts an ASN.1 DER ECDSA signature (as returned by WebAuthn
 * authenticators) into the 64-byte low-S `r || s` form Soroban requires.
 */
export function derToCompactLowS(der: Uint8Array): Uint8Array {
  if (der[0] !== 0x30) throw new Error("expected DER SEQUENCE");
  const [seqLen, body] = readDerLength(der, 1);
  if (body + seqLen !== der.length) throw new Error("bad DER SEQUENCE length");
  const [r, afterR] = readDerInteger(der, body);
  const [s, afterS] = readDerInteger(der, afterR);
  if (afterS !== der.length) throw new Error("trailing DER bytes");
  return normalizeLowS(concatBytes(bigTo32(r), bigTo32(s)));
}

/** Encodes a 64-byte `r || s` signature as ASN.1 DER. */
export function compactToDer(sig64: Uint8Array): Uint8Array {
  const enc = (v: Uint8Array): Uint8Array => {
    let i = 0;
    while (i < v.length - 1 && v[i] === 0) i++;
    let body = v.subarray(i);
    if ((body[0]! & 0x80) !== 0) body = concatBytes(Uint8Array.of(0), body);
    return concatBytes(Uint8Array.of(0x02, body.length), body);
  };
  const r = enc(sig64.subarray(0, 32));
  const s = enc(sig64.subarray(32));
  return concatBytes(Uint8Array.of(0x30, r.length + s.length), r, s);
}

/** Extracts `0x04 || X || Y` from a P-256 SubjectPublicKeyInfo (91 bytes). */
export function extractPublicKeyFromSpki(spki: Uint8Array): Uint8Array {
  if (spki.length < 65) throw new Error("SPKI too short");
  const pk = spki.subarray(spki.length - 65);
  if (pk[0] !== 0x04) throw new Error("SPKI does not hold an uncompressed P-256 key");
  return Uint8Array.from(pk);
}

type Cbor = number | bigint | string | boolean | null | Uint8Array | Cbor[] | Map<Cbor, Cbor>;

/** Minimal CBOR decoder for attestation objects and COSE keys. */
export function decodeCbor(data: Uint8Array): { value: Cbor; length: number } {
  let pos = 0;
  const readUint = (info: number): number => {
    if (info < 24) return info;
    const size = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : 0;
    if (size === 0) throw new Error("unsupported CBOR length");
    let v = 0;
    for (let i = 0; i < size; i++) v = v * 256 + data[pos++]!;
    return v;
  };
  const item = (): Cbor => {
    const head = data[pos++];
    if (head === undefined) throw new Error("truncated CBOR");
    const major = head >> 5;
    const info = head & 0x1f;
    switch (major) {
      case 0:
        return readUint(info);
      case 1:
        return -1 - readUint(info);
      case 2: {
        const n = readUint(info);
        const v = data.slice(pos, pos + n);
        pos += n;
        return v;
      }
      case 3: {
        const n = readUint(info);
        const v = new TextDecoder().decode(data.subarray(pos, pos + n));
        pos += n;
        return v;
      }
      case 4: {
        const n = readUint(info);
        const arr: Cbor[] = [];
        for (let i = 0; i < n; i++) arr.push(item());
        return arr;
      }
      case 5: {
        const n = readUint(info);
        const map = new Map<Cbor, Cbor>();
        for (let i = 0; i < n; i++) {
          const k = item();
          map.set(k, item());
        }
        return map;
      }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22 || info === 23) return null;
        throw new Error("unsupported CBOR simple value");
      default:
        throw new Error("unsupported CBOR major type");
    }
  };
  const value = item();
  return { value, length: pos };
}

/** Extracts `0x04 || X || Y` from a COSE_Key (EC2, P-256). */
export function extractPublicKeyFromCose(cose: Uint8Array): Uint8Array {
  const { value } = decodeCbor(cose);
  if (!(value instanceof Map)) throw new Error("COSE key must be a map");
  const kty = value.get(1);
  const crv = value.get(-1);
  const x = value.get(-2);
  const y = value.get(-3);
  if (kty !== 2 || crv !== 1 || !(x instanceof Uint8Array) || !(y instanceof Uint8Array)) {
    throw new Error("COSE key is not an EC2 P-256 key");
  }
  if (x.length !== 32 || y.length !== 32) throw new Error("bad COSE coordinate length");
  return concatBytes(Uint8Array.of(0x04), x, y);
}

/** Pulls the credential public key out of authenticator data with AT set. */
export function extractPublicKeyFromAuthData(authData: Uint8Array): Uint8Array {
  const flags = authData[32] ?? 0;
  if ((flags & 0x40) === 0) throw new Error("authenticator data has no attested credential");
  const credLen = (authData[53]! << 8) | authData[54]!;
  const coseStart = 55 + credLen;
  const { length } = decodeCbor(authData.subarray(coseStart));
  return extractPublicKeyFromCose(authData.subarray(coseStart, coseStart + length));
}

/** Extracts the P-256 key from a CBOR attestationObject. */
export function extractPublicKeyFromAttestation(attestationObject: Uint8Array): Uint8Array {
  const { value } = decodeCbor(attestationObject);
  if (!(value instanceof Map)) throw new Error("attestationObject must be a map");
  const authData = value.get("authData");
  if (!(authData instanceof Uint8Array)) throw new Error("attestationObject has no authData");
  return extractPublicKeyFromAuthData(authData);
}

/** W3C clientDataJSON for an assertion over `challenge`. */
export function buildClientDataJson(challenge: Uint8Array, origin: string): Uint8Array {
  const json = `{"type":"webauthn.get","challenge":"${base64UrlEncode(challenge)}","origin":"${origin}","crossOrigin":false}`;
  return utf8(json);
}

/** Authenticator data: SHA-256(rpId) || flags || 4-byte big-endian counter. */
export async function buildAuthenticatorData(rpId: string, flags = 0x05, counter = 1): Promise<Uint8Array> {
  const rpHash = await rpIdHash(rpId);
  const c = new Uint8Array(4);
  new DataView(c.buffer).setUint32(0, counter >>> 0);
  return concatBytes(rpHash, Uint8Array.of(flags & 0xff), c);
}

/**
 * `SHA-256(rpId)`: the 32-byte value a `paidmark-passkey-account` pins with
 * `rp_id_hash`, and the first 32 bytes of every authenticator data the
 * relying party's passkeys produce.
 */
export async function rpIdHash(rpId: string): Promise<Uint8Array> {
  if (!rpId || rpId.length > 253) throw new Error("rpId must be 1 to 253 characters");
  return sha256(utf8(rpId));
}

/** The RP ID hash an assertion was made for (first 32 bytes of authenticator data). */
export function authDataRpIdHash(authenticatorData: Uint8Array): Uint8Array {
  if (authenticatorData.length < 37) throw new Error("authenticator data must be at least 37 bytes");
  return authenticatorData.slice(0, 32);
}

/** `SHA-256(authenticatorData || SHA-256(clientDataJSON))`, what ES256 signs. */
export async function webAuthnDigest(sig: Pick<WebAuthnSigData, "authenticatorData" | "clientDataJson">): Promise<Uint8Array> {
  const clientHash = await sha256(sig.clientDataJson);
  return sha256(concatBytes(sig.authenticatorData, clientHash));
}

/** Creates a WebCrypto P-256 software passkey (no biometric hardware needed). */
export async function createSoftwarePasskey(rpId = "paidmark.local"): Promise<SoftwarePasskey> {
  const pair = (await globalThis.crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", pair.publicKey));
  return {
    kind: "software",
    credentialId: randomBytes(16),
    publicKey: raw,
    rpId,
    privateKey: pair.privateKey,
  };
}

export async function exportSoftwarePasskey(p: SoftwarePasskey): Promise<ExportedSoftwarePasskey> {
  const privateJwk = await globalThis.crypto.subtle.exportKey("jwk", p.privateKey);
  return {
    credentialIdHex: bytesToHex(p.credentialId),
    publicKeyHex: bytesToHex(p.publicKey),
    rpId: p.rpId,
    privateJwk,
  };
}

export async function importSoftwarePasskey(e: ExportedSoftwarePasskey): Promise<SoftwarePasskey> {
  const privateKey = await globalThis.crypto.subtle.importKey(
    "jwk",
    e.privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign"],
  );
  return {
    kind: "software",
    credentialId: hexToBytes(e.credentialIdHex),
    publicKey: hexToBytes(e.publicKeyHex),
    rpId: e.rpId,
    privateKey,
  };
}

export interface SoftwareSignOptions {
  origin?: string;
  flags?: number;
  counter?: number;
}

/**
 * Produces a genuine W3C WebAuthn assertion with a software P-256 key:
 * real authenticatorData, real clientDataJSON and a low-S signature over
 * `authenticatorData || SHA-256(clientDataJSON)`.
 */
export async function signWithSoftwarePasskey(
  passkey: SoftwarePasskey,
  challenge: Uint8Array,
  opts: SoftwareSignOptions = {},
): Promise<WebAuthnSigData> {
  if (challenge.length !== 32) throw new Error("challenge must be 32 bytes");
  const authenticatorData = await buildAuthenticatorData(passkey.rpId, opts.flags ?? 0x05, opts.counter ?? 1);
  const clientDataJson = buildClientDataJson(challenge, opts.origin ?? `https://${passkey.rpId}`);
  const clientHash = await sha256(clientDataJson);
  const message = concatBytes(authenticatorData, clientHash);
  const raw = new Uint8Array(
    await globalThis.crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, passkey.privateKey, message as BufferSource),
  );
  return { signature: normalizeLowS(raw), authenticatorData, clientDataJson };
}

/** Verifies an assertion locally with WebCrypto (same math as the contract). */
export async function verifyAssertionLocally(publicKey: Uint8Array, sig: WebAuthnSigData): Promise<boolean> {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    publicKey as BufferSource,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const clientHash = await sha256(sig.clientDataJson);
  const message = concatBytes(sig.authenticatorData, clientHash);
  return globalThis.crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    sig.signature as BufferSource,
    message as BufferSource,
  );
}

export interface BrowserPasskeyOptions {
  rpName?: string;
  rpId?: string;
  userName?: string;
}

/** True when this browser exposes WebAuthn with a platform authenticator. */
export async function isBrowserPasskeyAvailable(): Promise<boolean> {
  const PKC = (globalThis as { PublicKeyCredential?: { isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean> } })
    .PublicKeyCredential;
  if (!PKC || typeof PKC.isUserVerifyingPlatformAuthenticatorAvailable !== "function") return false;
  try {
    return await PKC.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

/**
 * Paidmark asks for user verification (biometric or PIN) by default. Only
 * when the browser rejects `"required"` itself (`NotSupportedError`,
 * `ConstraintError` or `TypeError`, for example an authenticator that
 * cannot verify the user) does it retry once with `"preferred"`. A user
 * cancel (`NotAllowedError`) is never retried.
 */
export type UserVerification = "required" | "preferred";

export function shouldRetryWithPreferred(e: unknown): boolean {
  const name = (e as { name?: unknown } | null)?.name;
  return name === "NotSupportedError" || name === "ConstraintError" || name === "TypeError";
}

/** Runs `run("required")`, retrying once with `"preferred"` when the browser rejects `"required"`. */
export async function withUserVerificationFallback<T>(run: (uv: UserVerification) => Promise<T>): Promise<T> {
  try {
    return await run("required");
  } catch (e) {
    if (!shouldRetryWithPreferred(e)) throw e;
    return run("preferred");
  }
}

/** Registers a real platform passkey (Face ID, Touch ID, Windows Hello). */
export async function createBrowserPasskey(opts: BrowserPasskeyOptions = {}): Promise<PasskeyPublicInfo> {
  const rpId = opts.rpId ?? globalThis.location.hostname;
  const userName = opts.userName ?? "paidmark-user";
  const user = { id: randomBytes(16) as BufferSource, name: userName, displayName: userName };
  let userVerified = false;
  const cred = (await withUserVerificationFallback((userVerification) => {
    userVerified = userVerification === "required";
    return navigator.credentials.create({
      publicKey: {
        challenge: randomBytes(32) as BufferSource,
        rp: { name: opts.rpName ?? "Paidmark", id: rpId },
        user,
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: { userVerification, residentKey: "preferred" },
        attestation: "none",
        timeout: 60_000,
      },
    });
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("passkey creation was cancelled");
  const response = cred.response as AuthenticatorAttestationResponse;
  let publicKey: Uint8Array;
  const spki = typeof response.getPublicKey === "function" ? response.getPublicKey() : null;
  if (spki) {
    publicKey = extractPublicKeyFromSpki(new Uint8Array(spki));
  } else {
    publicKey = extractPublicKeyFromAttestation(new Uint8Array(response.attestationObject));
  }
  return { kind: "browser", credentialId: new Uint8Array(cred.rawId), publicKey, rpId, userVerified };
}

/** Signs a 32-byte challenge with a registered platform passkey. */
export async function signWithBrowserPasskey(
  credentialId: Uint8Array,
  challenge: Uint8Array,
  rpId: string = globalThis.location.hostname,
): Promise<WebAuthnSigData> {
  if (challenge.length !== 32) throw new Error("challenge must be 32 bytes");
  const cred = (await withUserVerificationFallback((userVerification) =>
    navigator.credentials.get({
      publicKey: {
        challenge: challenge as BufferSource,
        rpId,
        allowCredentials: [{ type: "public-key", id: credentialId as BufferSource }],
        userVerification,
        timeout: 60_000,
      },
    }),
  )) as PublicKeyCredential | null;
  if (!cred) throw new Error("passkey signing was cancelled");
  const response = cred.response as AuthenticatorAssertionResponse;
  return {
    signature: derToCompactLowS(new Uint8Array(response.signature)),
    authenticatorData: new Uint8Array(response.authenticatorData),
    clientDataJson: new Uint8Array(response.clientDataJSON),
  };
}

/** Hex and base64 transport form used by the HTTP API. */
export interface WebAuthnSigDataJson {
  signatureHex64: string;
  authenticatorDataHex: string;
  clientDataJsonBase64: string;
}

export function sigDataToJson(sig: WebAuthnSigData): WebAuthnSigDataJson {
  const b64 = base64UrlEncode(sig.clientDataJson).replace(/-/g, "+").replace(/_/g, "/");
  return {
    signatureHex64: bytesToHex(sig.signature),
    authenticatorDataHex: bytesToHex(sig.authenticatorData),
    clientDataJsonBase64: b64 + "=".repeat((4 - (b64.length % 4)) % 4),
  };
}

export function sigDataFromJson(j: WebAuthnSigDataJson): WebAuthnSigData {
  return {
    signature: hexToBytes(j.signatureHex64),
    authenticatorData: hexToBytes(j.authenticatorDataHex),
    clientDataJson: base64UrlDecode(j.clientDataJsonBase64),
  };
}
