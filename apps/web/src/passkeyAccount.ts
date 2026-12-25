import { RECOVERY_TRIAL_SECS, STELLAR_TESTNET, bytesToHex, type RecoveryFile } from "@paidmark/sdk/browser";
import { api } from "./api";
import { createBiometricPasskey, createInstantPasskey, saveWallet, toMeta, type NewPasskey, type WalletMeta, type WalletRecord } from "./wallet";

/** Who can put a new key on the account later: Paidmark's helper with a code, only the owner's file, or nobody. */
export type RecoveryChoice = "helper" | "own" | "none";

/**
 * Recovery files with a key of the owner's own. They live in this page's memory only: the browser
 * that might get lost is the wrong place to keep the way back in.
 */
const ownFiles = new Map<string, RecoveryFile>();

/** The recovery file of an account, while this browser can still write it. */
export function recoveryFileOf(meta: Pick<WalletMeta, "accountAddress" | "rpId" | "recoveryCode" | "createdAt">): RecoveryFile | null {
  const own = ownFiles.get(meta.accountAddress);
  if (own) return own;
  if (!meta.recoveryCode) return null;
  return {
    kind: "paidmark-recovery",
    version: 1,
    networkPassphrase: STELLAR_TESTNET.networkPassphrase,
    account: meta.accountAddress,
    rpId: meta.rpId,
    recoveryCode: meta.recoveryCode,
    createdAt: meta.createdAt,
  };
}

/**
 * Makes a passkey on this device, deploys its smart account through the
 * sponsor and saves the record in this browser. `biometric` asks the device
 * (face, fingerprint, Windows Hello); `instant` keeps a WebCrypto key here.
 * With `pay` the account starts with the test money for that invoice, in that token;
 * with `empty` it starts with nothing. `waitSecs` is how long a recovery has to wait.
 */
export async function createPasskeyAccount(kind: "biometric" | "instant", recovery: RecoveryChoice, pay?: { invoiceId: number; symbol: string }, empty = false, waitSecs = RECOVERY_TRIAL_SECS): Promise<WalletRecord> {
  // The Stellar library is needed to make the owner's key, and only then. It loads while the device asks for a finger.
  const rescue = recovery === "own" ? import("@paidmark/sdk/rescue") : null;
  rescue?.catch(() => undefined);
  const pk: NewPasskey = kind === "biometric" ? await createBiometricPasskey() : await createInstantPasskey();
  const own = rescue ? (await rescue).newRecoveryKey() : null;
  const r = await api.deployPasskey({
    credentialIdHex: bytesToHex(pk.credentialId),
    publicKeyHex65: bytesToHex(pk.publicKey),
    fundTestXlm: !empty,
    payInvoiceId: pay?.invoiceId,
    payWith: pay?.symbol,
    // Pin the account to this relying party: assertions made for any
    // other origin are rejected on-chain with RpIdMismatch.
    rpId: pk.rpId,
    // A device that checks its owner is asked to do so for every signature, by the contract as well.
    requireVerification: pk.userVerified === true,
    ...(recovery === "none" ? {} : { recoveryDelaySecs: waitSecs }),
    ...(own ? { guardian: own.address } : { enableGuardian: recovery === "helper" }),
  });
  const rec: WalletRecord = {
    meta: toMeta(pk, r.accountAddress, {
      deployTxHash: r.txHash,
      fundingTxHash: r.fundingTxHash,
      feeSponsoredStroops: r.feeSponsoredStroops,
      rpIdHashHex: r.rpIdHashHex,
      guardian: r.guardian,
      recoveryCode: r.recoveryCode,
      rotationCount: 0,
    }),
    privateKey: pk.privateKey,
  };
  if (own) {
    ownFiles.set(r.accountAddress, {
      kind: "paidmark-recovery",
      version: 1,
      networkPassphrase: STELLAR_TESTNET.networkPassphrase,
      account: r.accountAddress,
      rpId: pk.rpId,
      recoveryKey: own.secret,
      createdAt: rec.meta.createdAt,
    });
  }
  await saveWallet(rec);
  return rec;
}
