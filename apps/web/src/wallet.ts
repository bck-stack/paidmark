/**
 * Browser passkey wallet storage.
 *
 * - Biometric passkeys (WebAuthn ES256) live in the platform authenticator;
 *   only the credential id and public key are stored here.
 * - Instant Browser P-256 passkeys use a WebCrypto key generated with
 *   `extractable: false`, kept as a CryptoKey object in IndexedDB. Page
 *   scripts can sign with it but cannot read the private key bytes.
 */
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
  /** Recovery code for `POST /api/passkey/rotate`; keep a copy outside this browser. */
  recoveryCode?: string | null;
  /** Number of guardian rotations applied to this account. */
  rotationCount?: number;
  /** Last guardian rotation transaction. */
  lastRotationTxHash?: string | null;
}

interface WalletRecord {
  meta: WalletMeta;
  privateKey?: CryptoKey;
}

const DB = "paidmark";
const STORE = "wallet";
const KEY = "primary";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).finally(() => db.close());
}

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
}

/** Instant Browser P-256 passkey with a non-extractable private key. */
export async function createInstantPasskey(): Promise<NewPasskey> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { kind: "software", credentialId: randomBytes(16), publicKey, rpId: location.hostname, privateKey: pair.privateKey };
}

export async function createBiometricPasskey(): Promise<NewPasskey> {
  const p = await createBrowserPasskey({ rpName: "Paidmark", rpId: location.hostname, userName: `paidmark-${Date.now()}` });
  return { kind: "browser", credentialId: p.credentialId, publicKey: p.publicKey, rpId: p.rpId };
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

/**
 * The wallet after a CAP-71 guardian rotation: same `C...` account, new
 * passkey. Recovery metadata (guardian, code, RP ID pin) carries over.
 */
export function rotatedWallet(prev: WalletRecord, next: NewPasskey, rotation: { txHash: string; rotationCount: number }): WalletRecord {
  return {
    meta: {
      ...prev.meta,
      kind: next.kind,
      credentialIdHex: bytesToHex(next.credentialId),
      publicKeyHex: bytesToHex(next.publicKey),
      rpId: next.rpId,
      rotationCount: rotation.rotationCount,
      lastRotationTxHash: rotation.txHash,
    },
    privateKey: next.privateKey,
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
