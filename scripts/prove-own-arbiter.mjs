#!/usr/bin/env node
/**
 * Proof #24: an invoice that names its own arbiter. The client and the arbiter
 * are two passkey accounts made here; this server holds neither key.
 *
 *   1. Creates a 2 EUR invoice (XLM) with `arbiter` = the arbiter's account.
 *   2. The client pays it, the demo studio delivers, the client objects.
 *   3. The server's own arbiter key is refused (409 ArbiterNotManaged).
 *   4. The named arbiter signs `resolve_dispute` and everything that the
 *      invoice still holds returns to the client in that transaction.
 * Usage: node scripts/prove-own-arbiter.mjs   (needs pnpm build and the deployer .env)
 */
import { bytesToHex, createSoftwarePasskey, explorerTx, fromE7, hexToBytes, sigDataToJson, signWithSoftwarePasskey } from "../packages/sdk/dist/index.js";
import { call, readDeployment, startApi, writeDeployment } from "./live-api.mjs";

const STEP = 24;
const log = (m) => console.log(`[own-arbiter] ${m}`);

const api = await startApi();
try {
  const post = (path, body) => call(api.base, "POST", path, body);
  const health = await call(api.base, "GET", "/api/health");
  const account = async (name, fundTestXlm) => {
    const passkey = await createSoftwarePasskey("paidmark.local");
    const { accountAddress } = await post("/api/passkey/deploy", { credentialIdHex: bytesToHex(passkey.credentialId), publicKeyHex65: bytesToHex(passkey.publicKey), fundTestXlm, rpId: passkey.rpId });
    log(`${name}: ${accountAddress}`);
    const sign = async (prep) => ({ requestId: prep.requestId, ...sigDataToJson(await signWithSoftwarePasskey(passkey, hexToBytes(prep.challengeHex32))) });
    return { address: accountAddress, sign };
  };
  const client = await account("client", true);
  const arbiter = await account("arbiter", false);

  const created = await post("/api/invoices/create", {
    reference: "Logo design (own arbiter)",
    currency: "EUR",
    amount: "2",
    pay: "XLM",
    milestones: [
      { label: "Delivery", bps: 5000 },
      { label: "Sign-off", bps: 5000 },
    ],
    payer: client.address,
    arbiter: arbiter.address,
    webhookUrl: "demo-studio",
  });
  const id = created.invoiceId;
  log(`create_invoice #${id} (${created.txHash})`);
  const funded = await post(`/api/invoices/${id}/fund/submit`, await client.sign(await post(`/api/invoices/${id}/fund/prepare`, { payer: client.address })));
  // The studio's program hears about the payment and delivers by itself.
  let review;
  for (let i = 0; i < 30 && !Number(review?.delivered_at); i++) {
    await new Promise((r) => setTimeout(r, 1_500));
    review = (await call(api.base, "GET", `/api/invoices/${id}`)).milestoneReview[0];
  }
  if (!Number(review?.delivered_at)) throw new Error(`the studio delivered nothing on #${id}`);
  const disputed = await post(`/api/invoices/${id}/milestones/submit`, await client.sign(await post(`/api/invoices/${id}/milestones/0/dispute/prepare`)));
  log(`paid ${funded.txHash}, delivered with file ${review.file_hash.slice(0, 12)}..., disputed ${disputed.txHash}`);

  const refused = await fetch(`${api.base}/api/invoices/${id}/studio/arbitrate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ milestoneIndex: 0, payStudio: true }) });
  const { code } = await refused.json();
  if (refused.status !== 409 || code !== "ArbiterNotManaged") throw new Error(`the server's arbiter was answered ${refused.status} ${code}, expected 409 ArbiterNotManaged`);

  const resolved = await post(`/api/invoices/${id}/milestones/submit`, await arbiter.sign(await post(`/api/invoices/${id}/milestones/0/resolve/prepare`, { payStudio: false })));
  const { invoice } = await call(api.base, "GET", `/api/invoices/${id}`);
  if (invoice.arbiter !== arbiter.address || invoice.status !== "Refunded" || invoice.refunded_amount !== invoice.funded_amount) {
    throw new Error(`#${id} is ${invoice.status}, refunded ${invoice.refunded_amount} of ${invoice.funded_amount}, arbiter ${invoice.arbiter}`);
  }
  log(`resolve_dispute signed by the named arbiter (${resolved.txHash}): ${fromE7(invoice.refunded_amount)} XLM returned to the client`);

  const dep = readDeployment();
  dep.proofs = [
    ...dep.proofs.filter((p) => p.step !== STEP),
    {
      step: STEP,
      title: `paidmark-escrow.resolve_dispute #${id}: decided by the arbiter that the invoice names, a passkey account whose key the server does not hold; ${fromE7(invoice.refunded_amount)} XLM returned to the client`,
      txHash: resolved.txHash,
      ledger: resolved.tx.ledger,
      explorerUrl: explorerTx(resolved.txHash),
      cpuInstructions: resolved.tx.cpuInstructions,
      checkAuthCpuInstructions: resolved.tx.checkAuthCpuInstructions,
      feeChargedStroops: resolved.tx.feeSponsoredStroops,
      feeBumped: resolved.tx.feeBumped,
      feeSource: resolved.tx.feeSource,
      innerSource: health.channelPublicKey,
      passkeyAuthEntries: 1,
      contract: "paidmark-escrow",
      invoiceId: id,
      arbiter: arbiter.address,
      serverArbiterRefused: "409 ArbiterNotManaged",
      relatedTxs: [
        { label: "create_invoice", txHash: created.txHash },
        { label: "deposit_for_invoice", txHash: funded.txHash },
        { label: "dispute_milestone", txHash: disputed.txHash },
      ],
    },
  ];
  writeDeployment(dep);
  log(`recorded Proof #${STEP} in deployments/testnet.json`);
} catch (e) {
  console.error(`[own-arbiter] FAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  api.stop();
}
