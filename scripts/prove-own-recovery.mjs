#!/usr/bin/env node
/**
 * Proof #27: a passkey account whose guardian is a recovery key that only its owner has.
 *
 *   1. The API opens the account with that guardian and sends it test XLM.
 *   2. Paidmark's helper is refused (403 GuardianNotManaged). Then the API is stopped.
 *   3. The recovery file alone does the rest, over Stellar's public RPC server: the recovery key
 *      replaces the lost passkey and everything in the account goes to another address.
 * Usage: node scripts/prove-own-recovery.mjs   (needs pnpm build and the deployer .env)
 */
import { Keypair, PaidmarkStellar, bytesToHex, createSoftwarePasskey, explorerTx, friendbotFund, fromE7, lookAtAccount, moveMoney, newRecoveryKey, parseRecoveryFile, recoveryFileText } from "../packages/sdk/dist/index.js";
import { call, readDeployment, startApi, writeDeployment } from "./live-api.mjs";

const STEP = 27;
const log = (m) => console.log(`[own-recovery] ${m}`);
const dep = readDeployment();
const key = newRecoveryKey();
const lost = await createSoftwarePasskey("paidmark.local");

const api = await startApi();
let opened;
let refused;
try {
  opened = await call(api.base, "POST", "/api/passkey/deploy", {
    credentialIdHex: bytesToHex(lost.credentialId),
    publicKeyHex65: bytesToHex(lost.publicKey),
    fundTestXlm: true,
    rpId: lost.rpId,
    guardian: key.address,
  });
  const next = await createSoftwarePasskey(lost.rpId);
  const res = await fetch(`${api.base}/api/passkey/rotate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ accountId: opened.accountAddress, newCredentialId: bytesToHex(next.credentialId), newPublicKey: bytesToHex(next.publicKey), newRpId: lost.rpId, recoveryCode: "0".repeat(32) }),
  });
  refused = `${res.status} ${(await res.json()).code}`;
} finally {
  api.stop();
}
if (refused !== "403 GuardianNotManaged") throw new Error(`Paidmark's helper was answered ${refused}, expected 403 GuardianNotManaged`);
log(`account ${opened.accountAddress} listens to ${key.address}; Paidmark's helper: ${refused}; API stopped`);

const file = parseRecoveryFile(
  recoveryFileText({ kind: "paidmark-recovery", version: 1, networkPassphrase: dep.networkPassphrase, account: opened.accountAddress, rpId: lost.rpId, recoveryKey: key.secret, createdAt: new Date().toISOString() }),
);
const chain = new PaidmarkStellar({ rpcUrl: dep.rpcUrl });
const to = Keypair.random().publicKey();
await friendbotFund(to);
const moved = await moveMoney(chain, file, to, log);
const after = await lookAtAccount(chain, opened.accountAddress);
if (moved.sent.length !== 1 || moved.failed.length || after.holds.length || after.rotationCount !== 1) throw new Error(`unexpected result: ${JSON.stringify({ sent: moved.sent.length, failed: moved.failed, after }, (_k, v) => (typeof v === "bigint" ? String(v) : v))}`);
const [xlm] = moved.sent;
log(`rotate_passkey ${moved.rotation.hash}, ${fromE7(xlm.amount)} XLM to ${to} ${xlm.txHash}`);

dep.proofs = [
  ...dep.proofs.filter((p) => p.step !== STEP),
  {
    step: STEP,
    title: `paidmark-passkey-account.rotate_passkey on ${opened.accountAddress}: recovered with a key that only the owner has, with Paidmark's API stopped; the ${fromE7(xlm.amount)} XLM in the account then went to an address the owner chose`,
    txHash: moved.rotation.hash,
    ledger: moved.rotation.ledger,
    explorerUrl: explorerTx(moved.rotation.hash),
    cpuInstructions: moved.rotation.cpuInstructions,
    checkAuthCpuInstructions: 0,
    feeChargedStroops: moved.rotation.feeChargedStroops,
    feeBumped: false,
    feeSource: key.address,
    innerSource: key.address,
    passkeyAuthEntries: 0,
    contract: "paidmark-passkey-account",
    account: opened.accountAddress,
    guardian: key.address,
    serverHelperRefused: refused,
    relatedTxs: [
      { label: "deploy_passkey_account", txHash: opened.txHash },
      { label: `transfer of ${fromE7(xlm.amount)} XLM, signed with the new passkey`, txHash: xlm.txHash },
    ],
  },
];
writeDeployment(dep);
log(`recorded Proof #${STEP} in deployments/testnet.json`);
