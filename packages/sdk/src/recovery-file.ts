import { isAccountIdLocal, isContractIdLocal, isSecretKeyLocal } from "./muxed-core.js";

/**
 * The file that gets its owner back into a passkey account from another device. It holds one of
 * two things: a recovery key that only the owner has, or the code that Paidmark's recovery helper
 * asks for. Browser safe: no Stellar SDK. What the key can do on the ledger is in `rescue.ts`.
 */
export interface RecoveryFile {
  kind: "paidmark-recovery";
  version: 1;
  networkPassphrase: string;
  /** The `C...` passkey account. */
  account: string;
  /** The website the account is pinned to; a replacement key must sign for the same one. */
  rpId: string;
  /** Secret `S...` key of the guardian. Whoever holds it can take the account over. */
  recoveryKey?: string;
  /** 128-bit code for `POST /api/passkey/recover`, when the guardian is Paidmark's helper. */
  recoveryCode?: string;
  createdAt: string;
}

/** Waiting time before a new passkey takes over: the length an owner needs to notice and stop a thief. */
export const RECOVERY_DELAY_SECS = 2 * 86_400;
/** A short one, so that the whole recovery can be tried on Testnet in one sitting. */
export const RECOVERY_TRIAL_SECS = 60;

export const recoveryFileName = (f: Pick<RecoveryFile, "account">): string => `paidmark-recovery-${f.account.slice(0, 4)}-${f.account.slice(-4)}.json`;

export function recoveryFileText(f: RecoveryFile): string {
  const note = f.recoveryKey
    ? "Keep this file private. It is the only way back into the account if the device is lost, and whoever has it can take the account over."
    : "Keep this file private. With it, Paidmark's recovery helper puts a new key on the account if the device is lost.";
  return `${JSON.stringify({ note, ...f }, null, 2)}\n`;
}

/** Reads a recovery file and says in plain words what is wrong with it. */
export function parseRecoveryFile(text: string): RecoveryFile {
  let j: Partial<RecoveryFile>;
  try {
    j = JSON.parse(text) as Partial<RecoveryFile>;
  } catch {
    throw new Error("This is not a Paidmark recovery file.");
  }
  if (!j || typeof j !== "object" || j.kind !== "paidmark-recovery") throw new Error("This is not a Paidmark recovery file.");
  if (j.version !== 1) throw new Error(`This recovery file has version ${String(j.version)}; only version 1 is known here.`);
  if (typeof j.account !== "string" || !isContractIdLocal(j.account)) throw new Error("The account address in this file is damaged.");
  if (typeof j.rpId !== "string" || !j.rpId) throw new Error("This file does not name the website of the account.");
  if (typeof j.networkPassphrase !== "string") throw new Error("This file does not name the network of the account.");
  if (Boolean(j.recoveryKey) === Boolean(j.recoveryCode)) throw new Error("This file must hold a recovery key or a recovery code.");
  if (j.recoveryKey && !isSecretKeyLocal(j.recoveryKey)) throw new Error("The recovery key in this file is damaged.");
  if (j.recoveryCode && !/^[0-9a-f]{32}$/i.test(j.recoveryCode)) throw new Error("The recovery code in this file is damaged.");
  return {
    kind: "paidmark-recovery",
    version: 1,
    networkPassphrase: j.networkPassphrase,
    account: j.account,
    rpId: j.rpId,
    ...(j.recoveryKey ? { recoveryKey: j.recoveryKey } : { recoveryCode: j.recoveryCode!.toLowerCase() }),
    createdAt: String(j.createdAt ?? ""),
  };
}

/** True for a `G...` or `C...` address that can receive tokens. */
export const isPayoutAddress = (s: string): boolean => isContractIdLocal(s) || isAccountIdLocal(s);
