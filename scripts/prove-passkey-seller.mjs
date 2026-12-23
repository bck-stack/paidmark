#!/usr/bin/env node
/**
 * Proof #15: true on-chain passkey seller identity on the deployed escrow.
 *
 *   1. Starts the built API (sponsor and relayer from .env) and deploys a
 *      studio passkey smart account (C...) through the factory, RP ID pinned
 *      to paidmark.local, fee-bumped.
 *   2. POST /api/invoices/prepare-create with creatorAccount = that account,
 *      signs the returned challenge with the studio passkey and submits it:
 *      create_invoice runs `creator.require_auth()` through the account's
 *      WebAuthn __check_auth, inside a FeeBumpTransaction (0 XLM for the seller).
 *   3. Funds the invoice from the demo payer passkey (fund-demo), so the
 *      cancel has escrow to return.
 *   4. Checks that the relayer cancel route refuses it (the relayer is not the
 *      creator), then POST /api/invoices/:id/prepare-cancel, signs with the
 *      studio passkey and submits: cancel_invoice runs
 *      `invoice.creator.require_auth()`, again fee-bumped, and refunds the
 *      unreleased escrow to the payer.
 *   5. Records Proof #15 and `passkeySeller` in deployments/testnet.json.
 *
 * Usage: node scripts/prove-passkey-seller.mjs   (needs pnpm build and the deployer .env)
 */
import {
  bytesToHex,
  createSoftwarePasskey,
  explorerTx,
  fromE7,
  hexToBytes,
  sigDataToJson,
  signWithSoftwarePasskey,
} from "../packages/sdk/dist/index.js";
import { call, readDeployment, startApi, writeDeployment } from "./live-api.mjs";

const REFERENCE = "Studio Passkey Seller Proof";
const log = (m) => console.log(`[passkey-seller] ${m}`);

async function main() {
  const api = await startApi();
  try {
    const health = await call(api.base, "GET", "/api/health");
    log(`API on ${api.base}, sponsor ${health.sponsorPublicKey}, relayer ${health.channelPublicKey}`);

    const studio = await createSoftwarePasskey("paidmark.local");
    const deployed = await call(api.base, "POST", "/api/passkey/deploy", {
      credentialIdHex: bytesToHex(studio.credentialId),
      publicKeyHex65: bytesToHex(studio.publicKey),
      fundTestXlm: false,
      rpId: studio.rpId,
    });
    const account = deployed.accountAddress;
    log(`studio passkey account ${account} deployed (${deployed.txHash}), RP ID hash ${deployed.rpIdHashHex}`);

    const sign = async (prep) => sigDataToJson(await signWithSoftwarePasskey(studio, hexToBytes(prep.challengeHex32)));

    const prepCreate = await call(api.base, "POST", "/api/invoices/prepare-create", {
      reference: REFERENCE,
      currency: "EUR",
      amount: "2",
      pay: "XLM",
      slippageBps: 150,
      expiryDays: 30,
      milestones: [
        { label: "Delivery", bps: 5000 },
        { label: "Sign-off", bps: 5000 },
      ],
      creatorAccount: account,
    });
    if (Buffer.from(prepCreate.challengeBase64Url, "base64url").toString("hex") !== prepCreate.challengeHex32) throw new Error("challengeBase64Url differs from challengeHex32");
    const created = await call(api.base, "POST", "/api/invoices/submit-create", { prepareId: prepCreate.prepareId, ...(await sign(prepCreate)) });
    const id = created.invoiceId;
    log(`create_invoice #${id} signed by the studio passkey (${created.txHash}), __check_auth ~${created.tx.checkAuthCpuInstructions} CPU, fee source ${created.tx.feeSource}`);
    const afterCreate = (await call(api.base, "GET", `/api/invoices/${id}`)).invoice;
    if (afterCreate.creator !== account) throw new Error(`on-chain creator is ${afterCreate.creator}, expected ${account}`);

    const funded = await call(api.base, "POST", `/api/invoices/${id}/fund-demo`);
    log(`#${id} funded by the demo payer passkey: ${fromE7(funded.fundedStroops)} XLM (${funded.txHash})`);

    const relayer = await fetch(`${api.base}/api/invoices/${id}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cancelCode: "0".repeat(32) }),
    });
    if (relayer.status !== 403) throw new Error(`relayer cancel answered ${relayer.status}, expected 403`);
    log(`relayer cancel route refused #${id} with 403 (it needs a cancelCode, which only exists for invoices the relayer created)`);

    const prepCancel = await call(api.base, "POST", `/api/invoices/${id}/prepare-cancel`);
    const cancelled = await call(api.base, "POST", `/api/invoices/${id}/submit-cancel`, { prepareId: prepCancel.prepareId, ...(await sign(prepCancel)) });
    const final = (await call(api.base, "GET", `/api/invoices/${id}`)).invoice;
    if (final.status !== "Refunded" || final.refunded_amount !== funded.fundedStroops || cancelled.refundedStroops !== funded.fundedStroops) {
      throw new Error(`#${id} is ${final.status}, refunded ${final.refunded_amount} of ${funded.fundedStroops}`);
    }
    log(`cancel_invoice #${id} signed by the studio passkey (${cancelled.txHash}): ${fromE7(cancelled.refundedStroops)} XLM refunded to ${cancelled.payer}`);

    const signer = await call(api.base, "GET", `/api/passkey/${account}`);
    const dep = readDeployment();
    dep.accounts = { ...dep.accounts, studioSellerPasskeyAccount: account };
    dep.passkeySeller = {
      account,
      rpId: studio.rpId,
      rpIdHash: deployed.rpIdHashHex,
      credentialIdHex: bytesToHex(studio.credentialId),
      publicKeyHex: bytesToHex(studio.publicKey),
      deployTx: deployed.txHash,
      invoiceId: id,
      createTx: created.txHash,
      fundingTx: funded.txHash,
      cancelTx: cancelled.txHash,
      refundedStroops: cancelled.refundedStroops,
      refundedTo: cancelled.payer,
      authCount: signer.authCount,
      relayerCancelRejected: 403,
      proofStep: 15,
    };
    const proofs = dep.proofs.filter((p) => p.step !== 15);
    proofs.push({
      step: 15,
      title: `paidmark-escrow.create_invoice #${id} and cancel_invoice #${id}: on-chain passkey seller identity; the studio's own passkey smart account ${account} is the creator and signs both calls (WebAuthn __check_auth, FeeBumpTransaction, 0 XLM for the seller); cancel refunds the funded escrow to the payer`,
      txHash: created.txHash,
      ledger: created.tx.ledger,
      explorerUrl: explorerTx(created.txHash),
      cpuInstructions: created.tx.cpuInstructions,
      checkAuthCpuInstructions: created.tx.checkAuthCpuInstructions,
      feeChargedStroops: created.tx.feeSponsoredStroops,
      feeBumped: created.tx.feeBumped,
      feeSource: created.tx.feeSource,
      innerSource: health.channelPublicKey,
      passkeyAuthEntries: 1,
      contract: "paidmark-escrow",
      invoiceId: id,
      creator: account,
      cancelTxHash: cancelled.txHash,
      cancelCpuInstructions: cancelled.tx.cpuInstructions,
      cancelCheckAuthCpuInstructions: cancelled.tx.checkAuthCpuInstructions,
      cancelFeeBumped: cancelled.tx.feeBumped,
      refundedStroops: cancelled.refundedStroops,
      status: final.status,
      relatedTxs: [
        { label: "cancel_invoice (creator passkey)", txHash: cancelled.txHash },
        { label: "deposit_for_invoice (demo payer)", txHash: funded.txHash },
        { label: "deploy_passkey_account (studio)", txHash: deployed.txHash },
      ],
    });
    dep.proofs = proofs;
    writeDeployment(dep);
    log(`recorded Proof #15 in deployments/testnet.json`);
  } finally {
    api.stop();
  }
}

main().catch((e) => {
  console.error(`[passkey-seller] FAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
