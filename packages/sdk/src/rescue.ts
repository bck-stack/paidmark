/**
 * What the owner of a passkey account can do with a recovery key of their own, without Paidmark:
 * no API, no website, no arbiter. The recovery key signs, pays the network fee and talks to a
 * public Stellar RPC server directly.
 *
 * The account contract lets its guardian do one thing, `propose_recovery`: name another passkey.
 * That one takes over after the waiting time of the account, during which the passkey in use can
 * stop it. So a stolen recovery file does not take the account at once.
 *
 * Imports the Stellar SDK; the web app loads this module only when somebody needs it.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { p256 } from "@noble/curves/nist.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base64UrlEncode, bytesEqual, bytesToHex, hexToBytes, utf8 } from "./bytes.js";
import { PaidmarkContractError, parseContractErrorCode } from "./errors.js";
import { isPayoutAddress, type RecoveryFile } from "./recovery-file.js";
import { PaidmarkStellar, TESTNET, friendbotFund, scv, type InvokeResult } from "./stellar.js";
import { importSoftwarePasskey, rpIdHash, signWithSoftwarePasskey, type SoftwarePasskey } from "./webauthn.js";

export { PaidmarkStellar } from "./stellar.js";
export { awardState, type AwardState } from "./award.js";

export interface HeldToken {
  symbol: "XLM" | "USDC" | "EURC";
  tokenId: string;
  amount: bigint;
}

export interface RescueAccount {
  guardian: string | null;
  credentialIdHex: string;
  rpIdHashHex: string | null;
  rotationCount: number;
  /** Waiting time between a proposal and the new key. */
  recoveryDelaySecs: number;
  /** A key somebody proposed; it takes over at `readyAt` (Unix seconds). */
  pending: { publicKeyHex: string; readyAt: number } | null;
  publicKeyHex: string;
  /** Tokens with a balance above zero. */
  holds: HeldToken[];
}

export interface MovedMoney {
  /** Transactions that put the key of the file on the account; empty when it was there already. */
  recovery: InvokeResult[];
  sent: (HeldToken & { txHash: string; explorerUrl: string })[];
  failed: (HeldToken & { reason: string })[];
}

type Chain = Pick<PaidmarkStellar, "read" | "invoke" | "tokenBalance" | "server" | "networkPassphrase">;

const TOKENS = [
  { symbol: "EURC", tokenId: TESTNET.eurcSac },
  { symbol: "USDC", tokenId: TESTNET.usdcSac },
  { symbol: "XLM", tokenId: TESTNET.nativeSac },
] as const;

/** Error codes of Stellar's own token contract, which are not Paidmark's. */
const TOKEN_ERRORS: Record<number, string> = {
  6: "the address is not an open Stellar account yet",
  10: "the balance is too small",
  11: "the address may not hold this token",
  13: "the address has not opted in to this token (no trustline)",
};

const reasonOf = (e: unknown): string => {
  const code = e instanceof PaidmarkContractError ? e.code : parseContractErrorCode(String(e));
  if (code !== null) return TOKEN_ERRORS[code] ?? `the token contract refused it (#${code})`;
  return (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 160);
};

/** A fresh recovery key. Its `G...` address becomes the guardian of the new account. */
export function newRecoveryKey(): { address: string; secret: string } {
  const k = Keypair.random();
  return { address: k.publicKey(), secret: k.secret() };
}

/** Reads the account from the ledger. */
export async function lookAtAccount(chain: Chain, account: string): Promise<RescueAccount> {
  const [signer, recovery, ...amounts] = await Promise.all([
    chain.read<{ credential_id: string; public_key: string; guardian: string | null; recovery_delay_secs: number; rp_id_hash: string | null; rotation_count: number }>(account, "get_signer"),
    chain.read<{ public_key: string; ready_at: string } | null>(account, "get_recovery"),
    ...TOKENS.map((t) => chain.tokenBalance(t.tokenId, account)),
  ]);
  return {
    guardian: signer.value.guardian ?? null,
    credentialIdHex: signer.value.credential_id,
    rpIdHashHex: signer.value.rp_id_hash ?? null,
    rotationCount: Number(signer.value.rotation_count),
    recoveryDelaySecs: Number(signer.value.recovery_delay_secs),
    pending: recovery.value && { publicKeyHex: recovery.value.public_key, readyAt: Number(recovery.value.ready_at) },
    publicKeyHex: signer.value.public_key,
    holds: TOKENS.map((t, i) => ({ ...t, amount: amounts[i]! })).filter((t) => t.amount > 0n),
  };
}

/** The recovery key of the file, after checking that this account really listens to it. */
async function guardianKey(chain: Chain, file: RecoveryFile): Promise<Keypair> {
  if (!file.recoveryKey) throw new Error("This file holds a code for Paidmark's recovery helper, not a key of your own.");
  if (file.networkPassphrase !== chain.networkPassphrase) throw new Error("This file belongs to another Stellar network.");
  const key = Keypair.fromSecret(file.recoveryKey);
  const [{ guardian, rpIdHashHex }, pin] = await Promise.all([lookAtAccount(chain, file.account), rpIdHash(file.rpId)]);
  if (guardian !== key.publicKey()) throw new Error(`The account ${file.account} does not listen to the recovery key in this file.`);
  if (rpIdHashHex && !bytesEqual(hexToBytes(rpIdHashHex), pin)) throw new Error(`The account is not pinned to ${file.rpId}, as this file says.`);
  return key;
}

/** Signing needs an open Stellar account; on Testnet Friendbot opens it for free. */
async function openAccount(chain: Chain, key: Keypair): Promise<void> {
  const exists = (): Promise<boolean> => chain.server.getAccount(key.publicKey()).then(() => true, () => false);
  if (await exists()) return;
  await friendbotFund(key.publicKey());
  for (let i = 0; i < 20; i++) {
    if (await exists()) return;
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error("Stellar has not opened the account of the recovery key yet. Try again in a minute.");
}

const propose = (chain: Chain, account: string, key: Keypair, next: { credentialId: Uint8Array; publicKey: Uint8Array }): Promise<InvokeResult> =>
  chain.invoke({
    source: key,
    contractId: account,
    method: "propose_recovery",
    args: [scv.bytes(next.credentialId), scv.bytes(next.publicKey)],
    signers: { [account]: { kind: "delegates", delegates: [key] } },
  });

/** Names a new passkey for the account. It takes over at `readyAt` (Unix seconds), with `finishRecovery`. */
export async function proposePasskey(chain: Chain, file: RecoveryFile, next: { credentialId: Uint8Array; publicKey: Uint8Array }): Promise<{ result: InvokeResult; readyAt: number }> {
  const key = await guardianKey(chain, file);
  await openAccount(chain, key);
  const result = await propose(chain, file.account, key, next);
  return { result, readyAt: Number(result.returnValue) };
}

/** Puts the proposed passkey on the account once its time has come. The old one stops working in the same transaction. */
export async function finishRecovery(chain: Chain, file: RecoveryFile): Promise<InvokeResult> {
  if (!file.recoveryKey) throw new Error("This file holds a code for Paidmark's recovery helper, not a key of your own.");
  const key = Keypair.fromSecret(file.recoveryKey);
  await openAccount(chain, key);
  for (let tries = 5; ; tries--) {
    try {
      return await chain.invoke({ source: key, contractId: file.account, method: "finish_recovery", args: [], signers: {} });
    } catch (e) {
      // The ledger's clock moves with every new ledger, about 5 seconds behind this one.
      if (tries <= 0 || !(e instanceof PaidmarkContractError) || e.errorName !== "RecoveryNotReady") throw e;
      await wait(5_000);
    }
  }
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * The passkey that moves the money out. It follows from the recovery key, so the same file finds
 * it again after the waiting time, on any device.
 */
export async function rescuePasskey(file: RecoveryFile): Promise<SoftwarePasskey> {
  for (let n = 0; ; n++) {
    const scalar = hmac(sha256, utf8(file.recoveryKey!), utf8(`paidmark-rescue-key-v1:${file.account}:${n}`));
    if (!p256.utils.isValidSecretKey(scalar)) continue;
    const pub = p256.getPublicKey(scalar, false);
    const [d, x, y] = [scalar, pub.slice(1, 33), pub.slice(33)].map(base64UrlEncode);
    return importSoftwarePasskey({
      credentialIdHex: bytesToHex(sha256(pub).slice(0, 16)),
      publicKeyHex: bytesToHex(pub),
      rpId: file.rpId,
      privateJwk: { kty: "EC", crv: "P-256", d: d!, x: x!, y: y!, ext: true, key_ops: ["sign"] },
    });
  }
}

/** Below this the page waits for the ledger itself; above it the owner comes back later with the file. */
const STAY_SECS = 150;

/**
 * Sends everything the account holds to `to`. Each transfer is tried in a simulation first, so an
 * address that cannot take the money is found before the old passkey is replaced. On an account
 * with a long waiting time the first call only starts the wait and returns `waitUntil`; the same
 * call afterwards moves the money. Run it again for money that arrives later.
 */
export async function moveMoney(chain: Chain, file: RecoveryFile, to: string, onStep: (text: string) => void = () => {}): Promise<MovedMoney | { waitUntil: number }> {
  if (!isPayoutAddress(to)) throw new Error("Enter a Stellar address that starts with G or C.");
  if (to === file.account) throw new Error("This is the account itself. Enter the address that should receive the money.");
  const [key, { holds, pending, publicKeyHex }] = await Promise.all([guardianKey(chain, file), lookAtAccount(chain, file.account)]);
  if (holds.length === 0) throw new Error("This account holds no money.");
  const argsOf = (t: HeldToken) => [scv.address(file.account), scv.address(to), scv.i128(t.amount)];
  const failed: MovedMoney["failed"] = [];
  const ready: HeldToken[] = [];
  for (const t of holds) {
    try {
      await chain.read(t.tokenId, "transfer", argsOf(t));
      ready.push(t);
    } catch (e) {
      failed.push({ ...t, reason: reasonOf(e) });
    }
  }
  if (ready.length === 0) throw new Error(`${to} cannot receive this money: ${failed.map((f) => `${f.symbol}: ${f.reason}`).join("; ")}`);

  await openAccount(chain, key);
  const passkey = await rescuePasskey(file);
  const mine = bytesToHex(passkey.publicKey);
  const recovery: InvokeResult[] = [];
  if (publicKeyHex !== mine) {
    let readyAt = pending?.publicKeyHex === mine ? pending.readyAt : 0;
    if (!readyAt) {
      onStep("Asking for a new key");
      const asked = await propose(chain, file.account, key, passkey);
      recovery.push(asked);
      readyAt = Number(asked.returnValue);
    }
    const left = readyAt - Date.now() / 1000;
    if (left > STAY_SECS) return { waitUntil: readyAt };
    if (left > 0) {
      onStep(`Waiting ${Math.ceil(left)} seconds, in which the old key could still stop this`);
      await wait(left * 1000);
    }
    onStep("Replacing the lost key");
    recovery.push(await finishRecovery(chain, file));
  }
  const sent: MovedMoney["sent"] = [];
  for (const t of ready) {
    onStep(`Sending ${t.symbol}`);
    try {
      const r = await chain.invoke({
        source: key,
        contractId: t.tokenId,
        method: "transfer",
        args: argsOf(t),
        signers: { [file.account]: { kind: "passkey", sign: (payload) => signWithSoftwarePasskey(passkey, payload) } },
      });
      sent.push({ ...t, txHash: r.hash, explorerUrl: r.explorerUrl });
    } catch (e) {
      failed.push({ ...t, reason: reasonOf(e) });
    }
  }
  return { recovery, sent, failed };
}
