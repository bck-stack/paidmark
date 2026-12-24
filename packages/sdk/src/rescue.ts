/**
 * What the owner of a passkey account can do with a recovery key of their own, without Paidmark:
 * no API, no website, no arbiter. The recovery key signs, pays the network fee and talks to a
 * public Stellar RPC server directly.
 *
 * The account contract lets its guardian do one thing, `rotate_passkey`. So a rescue is always
 * two steps: the recovery key puts a new passkey on the account, and that passkey signs.
 *
 * Imports the Stellar SDK; the web app loads this module only when somebody needs it.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { bytesEqual, hexToBytes } from "./bytes.js";
import { PaidmarkContractError, parseContractErrorCode } from "./errors.js";
import { isPayoutAddress, type RecoveryFile } from "./recovery-file.js";
import { PaidmarkStellar, TESTNET, friendbotFund, scv, type InvokeResult } from "./stellar.js";
import { createSoftwarePasskey, rpIdHash, signWithSoftwarePasskey } from "./webauthn.js";

export { PaidmarkStellar } from "./stellar.js";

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
  /** Tokens with a balance above zero. */
  holds: HeldToken[];
}

export interface MovedMoney {
  rotation: InvokeResult;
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
  const [signer, ...amounts] = await Promise.all([
    chain.read<{ credential_id: string; guardian: string | null; rp_id_hash: string | null; rotation_count: number }>(account, "get_signer"),
    ...TOKENS.map((t) => chain.tokenBalance(t.tokenId, account)),
  ]);
  return {
    guardian: signer.value.guardian ?? null,
    credentialIdHex: signer.value.credential_id,
    rpIdHashHex: signer.value.rp_id_hash ?? null,
    rotationCount: Number(signer.value.rotation_count),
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

const rotate = (chain: Chain, account: string, key: Keypair, next: { credentialId: Uint8Array; publicKey: Uint8Array }): Promise<InvokeResult> =>
  chain.invoke({
    source: key,
    contractId: account,
    method: "rotate_passkey",
    args: [scv.bytes(next.credentialId), scv.bytes(next.publicKey)],
    signers: { [account]: { kind: "delegates", delegates: [key] } },
  });

/** Puts a new passkey on the account. The old one stops working in the same transaction. */
export async function swapPasskey(chain: Chain, file: RecoveryFile, next: { credentialId: Uint8Array; publicKey: Uint8Array }): Promise<InvokeResult> {
  const key = await guardianKey(chain, file);
  await openAccount(chain, key);
  return rotate(chain, file.account, key, next);
}

/**
 * Sends everything the account holds to `to`. Each transfer is tried in a simulation first, so an
 * address that cannot take the money is found before the old passkey is replaced. The passkey
 * made for the transfers is thrown away afterwards; run it again for money that arrives later.
 */
export async function moveMoney(chain: Chain, file: RecoveryFile, to: string, onStep: (text: string) => void = () => {}): Promise<MovedMoney> {
  if (!isPayoutAddress(to)) throw new Error("Enter a Stellar address that starts with G or C.");
  if (to === file.account) throw new Error("This is the account itself. Enter the address that should receive the money.");
  const [key, { holds }] = await Promise.all([guardianKey(chain, file), lookAtAccount(chain, file.account)]);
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
  onStep("Replacing the lost key");
  const passkey = await createSoftwarePasskey(file.rpId);
  const rotation = await rotate(chain, file.account, key, passkey);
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
  return { rotation, sent, failed };
}
