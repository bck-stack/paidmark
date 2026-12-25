/**
 * A new key for an account whose device is gone. The account lets it in only
 * after a waiting time, in which the key in use can stop it. So the new key is
 * kept in this browser until then, also when the page is closed.
 */
import { useEffect, useState } from "react";
import { bytesToHex, type RecoveryFile } from "@paidmark/sdk/browser";
import { api } from "./api";
import { signPrepared } from "./signer";
import { dropWaitingKey, loadWaitingKey, saveWaitingKey, saveWallet, toMeta, type NewPasskey, type WaitingKey, type WalletRecord } from "./wallet";

/** The Stellar library, loaded when it is needed. The browser then talks to Stellar's public servers itself. */
export const loadRescue = () => import("@paidmark/sdk/rescue");

/** The ledger's clock runs a little behind this device's. */
const LEDGER_LAG_SECS = 8;

export interface AccountRulesHere {
  rpIdHashHex: string | null;
  guardian: string | null;
}

/** Asks for `key` on the account of the file: with the owner's own key, or through Paidmark's helper with the code. */
export async function askForKey(file: RecoveryFile, key: NewPasskey, rules: AccountRulesHere): Promise<WaitingKey> {
  let readyAt: number;
  if (file.recoveryKey) {
    const { PaidmarkStellar, proposePasskey } = await loadRescue();
    readyAt = (await proposePasskey(new PaidmarkStellar(), file, key)).readyAt;
  } else {
    readyAt = (await api.recoverPasskey({ accountId: file.account, newCredentialId: bytesToHex(key.credentialId), newPublicKey: bytesToHex(key.publicKey), newRpId: file.rpId, recoveryCode: file.recoveryCode! })).readyAt;
  }
  const waiting: WaitingKey = { account: file.account, key, readyAt, recoveryCode: file.recoveryCode ?? null, ...rules };
  await saveWaitingKey(waiting);
  return waiting;
}

export interface Reopened {
  wallet: WalletRecord;
  txHash: string | null;
}

/** Puts the waiting key on the account. Nobody has to sign this; with the owner's file at hand it needs no server of Paidmark. */
export async function letKeyIn(w: WaitingKey, file: RecoveryFile | null): Promise<Reopened> {
  const { PaidmarkStellar, finishRecovery, lookAtAccount } = await loadRescue();
  const chain = new PaidmarkStellar();
  const now = await lookAtAccount(chain, w.account);
  const mine = bytesToHex(w.key.publicKey);
  let { rotationCount } = now;
  let txHash: string | null = null;
  if (now.publicKeyHex !== mine) {
    if (now.pending?.publicKeyHex !== mine) {
      await dropWaitingKey();
      throw new Error(now.pending ? "Somebody asked for another new key after this one, so this one no longer counts." : "The key in use has stopped this request. The account is still there, under that key.");
    }
    txHash = file?.recoveryKey && file.account === w.account ? (await finishRecovery(chain, file)).hash : (await api.finishRecovery(w.account)).txHash;
    rotationCount += 1;
  }
  const wallet: WalletRecord = {
    meta: toMeta(w.key, w.account, { rpIdHashHex: w.rpIdHashHex, guardian: w.guardian, recoveryCode: w.recoveryCode, rotationCount, lastRotationTxHash: txHash }),
    privateKey: w.key.privateKey,
  };
  await saveWallet(wallet);
  await dropWaitingKey();
  return { wallet, txHash };
}

/** The key in use refuses the proposed one. */
export async function stopRecovery(wallet: WalletRecord): Promise<{ txHash: string }> {
  return api.cancelRecoverySubmit(await signPrepared(await api.cancelRecoveryPrepare(wallet.meta.accountAddress), wallet));
}

/** The key this browser is waiting with, and the seconds left; `undefined` until the browser has answered. */
export function useWaitingKey() {
  const [waiting, setWaiting] = useState<WaitingKey | null | undefined>(undefined);
  const [, tick] = useState(0);
  useEffect(() => {
    void loadWaitingKey().then(setWaiting);
  }, []);
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [waiting]);
  const left = waiting ? Math.max(0, Math.ceil(waiting.readyAt + LEDGER_LAG_SECS - Date.now() / 1000)) : 0;
  return { waiting, setWaiting, left };
}

export function waitText(secs: number): string {
  if (secs >= 2 * 3600) return `${Math.round(secs / 3600)} hours`;
  if (secs >= 120) return `${Math.round(secs / 60)} minutes`;
  return secs === 1 ? "1 second" : `${secs} seconds`;
}
