import { bytesToHex } from "@paidmark/sdk/browser";
import { api } from "./api";
import { createBiometricPasskey, createInstantPasskey, saveWallet, toMeta, type NewPasskey, type WalletRecord } from "./wallet";

/**
 * Makes a passkey on this device, deploys its smart account through the
 * sponsor and saves the record in this browser. `biometric` asks the device
 * (face, fingerprint, Windows Hello); `instant` keeps a WebCrypto key here.
 * With `payInvoiceId` the account starts with the test money for that invoice;
 * with `empty` it starts with nothing.
 */
export async function createPasskeyAccount(kind: "biometric" | "instant", enableGuardian: boolean, payInvoiceId?: number, empty = false): Promise<WalletRecord> {
  const pk: NewPasskey = kind === "biometric" ? await createBiometricPasskey() : await createInstantPasskey();
  const r = await api.deployPasskey({
    credentialIdHex: bytesToHex(pk.credentialId),
    publicKeyHex65: bytesToHex(pk.publicKey),
    fundTestXlm: !empty,
    payInvoiceId,
    // Pin the account to this relying party: assertions made for any
    // other origin are rejected on-chain with RpIdMismatch.
    rpId: pk.rpId,
    enableGuardian,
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
  await saveWallet(rec);
  return rec;
}
