import { hexToBytes, sigDataToJson } from "@paidmark/sdk/browser";
import type { PrepareInfo, SignedRequest } from "./api";
import { signWithStellarWallet } from "./stellarWallet";
import { signChallenge, type WalletRecord } from "./wallet";

/**
 * Who signs a milestone release: `wallet` is the visitor's own passkey in
 * this browser, `stellar` the wallet extension of a classic `G...` payer,
 * `demo` a server-held Testnet key (the demo payer passkey or the demo
 * wallet), null means the payer's key is not here.
 */
export type ReleaseSigner = "wallet" | "stellar" | "demo" | null;

/** Has the payer sign what the API prepared: with this browser's passkey, or with the wallet extension for a `G...` account. */
export async function signPrepared(prep: PrepareInfo, wallet: WalletRecord | null): Promise<SignedRequest> {
  if (prep.authPreimageXdr) {
    return { requestId: prep.requestId, walletSignatureBase64: await signWithStellarWallet(prep.authPreimageXdr, prep.signer) };
  }
  if (!wallet) throw new Error("Create or load your passkey in tab 1 first.");
  return { requestId: prep.requestId, ...sigDataToJson(await signChallenge(wallet, hexToBytes(prep.challengeHex32))) };
}

export function releaseSignerOf(
  payer: string | null,
  wallet: WalletRecord | null,
  demoAccount: string | null,
  externalAccount: string | null,
): ReleaseSigner {
  if (!payer) return null;
  if (wallet && payer === wallet.meta.accountAddress) return "wallet";
  if (payer === demoAccount || payer === externalAccount) return "demo";
  if (payer.startsWith("G")) return "stellar";
  return null;
}

/** Release button labels; they say who really signs. */
export const RELEASE_LABEL = {
  wallet: "Approve & Release Milestone with My Passkey (0 XLM Fee)",
  stellar: "Approve & Release Milestone with Varial (Freighter) (0 XLM Fee)",
  demo: "Approve & Release as Demo Client (Server Test Key, 0 XLM Fee)",
  none: "Approve & Release Milestone with Passkey (0 XLM Fee)",
} as const;

export const releaseLabel = (signer: ReleaseSigner): string => RELEASE_LABEL[signer ?? "none"];

/** What kind of key the visitor's own passkey is, for the release note. */
export function ownKeyDescription(wallet: WalletRecord, plain: boolean): string {
  if (wallet.meta.kind === "browser") {
    return plain ? "your device's passkey (face unlock, fingerprint or Windows Hello)" : "your device's WebAuthn platform passkey";
  }
  return plain ? "your instant browser passkey" : "your non-extractable WebCrypto P-256 passkey";
}
