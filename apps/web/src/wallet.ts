/**
 * Browser passkey wallet storage.
 *
 * - Biometric passkeys (WebAuthn ES256) live in the platform authenticator;
 *   only the credential id and public key are stored here.
 * - Instant Browser P-256 passkeys use a WebCrypto key generated with
 *   `extractable: false`, kept as a CryptoKey object in IndexedDB. Page
 *   scripts can sign with it but cannot read the private key bytes.
 */
import { inStore } from "./browserDb";
import {
  bytesToHex,
  createBrowserPasskey,
  hexToBytes,
  isBrowserPasskeyAvailable as deviceHasPasskeys,
  randomBytes,
  signWithBrowserPasskey,
  signWithSoftwarePasskey,
  type SoftwarePasskey,
  type WebAuthnSigData,
} from "@paidmark/sdk/browser";
import { isTelegramMiniApp } from "./telegramWebApp";

export interface WalletMeta {
  kind: "browser" | "software";
  credentialIdHex: string;
  publicKeyHex: string;
  rpId: string;
  accountAddress: string;
  createdAt: string;
  deployTxHash: string | null;
  fundingTxHash: string | null;
  feeSponsoredStroops: number | null;
  /** SHA-256 of the RP ID the on-chain account is pinned to (null or absent: not pinned). */
  rpIdHashHex?: string | null;
  /** CAP-71 recovery guardian registered on the account (null or absent: none). */
  guardian?: string | null;
  /** Recovery code for `POST /api/passkey/recover`; keep a copy outside this browser. */
  recoveryCode?: string | null;
  /** How often the key of this account was replaced. */
  rotationCount?: number;
  /** The transaction that put this key on the account, after a recovery. */
  lastRotationTxHash?: string | null;
}

interface WalletRecord {
  meta: WalletMeta;
  privateKey?: CryptoKey;
}

const KEY = "primary";
const tx = <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => inStore("wallet", mode, fn);

export async function loadWallet(): Promise<WalletRecord | null> {
  try {
    return ((await tx("readonly", (s) => s.get(KEY))) as WalletRecord | undefined) ?? null;
  } catch {
    return null;
  }
}

export async function saveWallet(rec: WalletRecord): Promise<void> {
  await tx("readwrite", (s) => s.put(rec, KEY));
}

export async function forgetWallet(): Promise<void> {
  await tx("readwrite", (s) => s.delete(KEY));
}

/**
 * True when this page may ask the device for a face, fingerprint or Windows Hello check. Telegram
 * opens Mini Apps in a frame or web view without the WebAuthn permission, where every request
 * fails with `NotAllowedError`, so there the browser key is offered instead.
 */
export async function isBrowserPasskeyAvailable(): Promise<boolean> {
  return !isTelegramMiniApp() && (await deviceHasPasskeys());
}

export interface NewPasskey {
  kind: "browser" | "software";
  credentialId: Uint8Array;
  publicKey: Uint8Array;
  rpId: string;
  privateKey?: CryptoKey;
  /** The device checked a face, a finger or a PIN when it made the key. */
  userVerified?: boolean;
}

/** A key that was asked for on an account and has to wait for its time. */
export interface WaitingKey {
  account: string;
  key: NewPasskey;
  /** Unix seconds. */
  readyAt: number;
  rpIdHashHex: string | null;
  guardian: string | null;
  recoveryCode: string | null;
}

const WAITING = "waiting";

export async function loadWaitingKey(): Promise<WaitingKey | null> {
  try {
    return ((await tx("readonly", (s) => s.get(WAITING))) as WaitingKey | undefined) ?? null;
  } catch {
    return null;
  }
}

export async function saveWaitingKey(w: WaitingKey): Promise<void> {
  await tx("readwrite", (s) => s.put(w, WAITING));
}

export async function dropWaitingKey(): Promise<void> {
  await tx("readwrite", (s) => s.delete(WAITING));
}

/** Instant Browser P-256 passkey with a non-extractable private key. */
export async function createInstantPasskey(): Promise<NewPasskey> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { kind: "software", credentialId: randomBytes(16), publicKey, rpId: location.hostname, privateKey: pair.privateKey };
}

/** The name a person finds in their password manager later. */
export const passkeyName = (at = new Date()): string => `Paidmark test account, ${at.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`;

export async function createBiometricPasskey(): Promise<NewPasskey> {
  const p = await createBrowserPasskey({ rpName: "Paidmark", rpId: location.hostname, userName: passkeyName() });
  return { kind: "browser", credentialId: p.credentialId, publicKey: p.publicKey, rpId: p.rpId, userVerified: p.userVerified };
}

export function toMeta(p: NewPasskey, accountAddress: string, extra: Partial<WalletMeta> = {}): WalletMeta {
  return {
    kind: p.kind,
    credentialIdHex: bytesToHex(p.credentialId),
    publicKeyHex: bytesToHex(p.publicKey),
    rpId: p.rpId,
    accountAddress,
    createdAt: new Date().toISOString(),
    deployTxHash: null,
    fundingTxHash: null,
    feeSponsoredStroops: null,
    ...extra,
  };
}

/** Signs a 32-byte challenge with the stored wallet passkey. */
export async function signChallenge(rec: WalletRecord, challenge: Uint8Array): Promise<WebAuthnSigData> {
  if (rec.meta.kind === "browser") {
    return signWithBrowserPasskey(hexToBytes(rec.meta.credentialIdHex), challenge, rec.meta.rpId);
  }
  if (!rec.privateKey) throw new Error("this browser no longer holds the passkey key");
  const pk: SoftwarePasskey = {
    kind: "software",
    credentialId: hexToBytes(rec.meta.credentialIdHex),
    publicKey: hexToBytes(rec.meta.publicKeyHex),
    rpId: rec.meta.rpId,
    privateKey: rec.privateKey,
  };
  return signWithSoftwarePasskey(pk, challenge, { origin: location.origin });
}

export type { WalletRecord };
