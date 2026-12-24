#!/usr/bin/env node
/**
 * Proof #25: a recipient who cannot be paid does not stop the others.
 *
 *   1. Creates a 2 EUR invoice (USDC) that is split between a studio account
 *      (70%) and a contractor (30%). Both can hold USDC.
 *   2. The contractor removes the USDC trustline. No USDC can reach it now.
 *      (A closed account would not do: since CAP-73 an XLM payment opens it.)
 *   3. The client pays and approves. The studio gets its share, the contract
 *      keeps the contractor's and says so in `get_held_shares`.
 *   4. The contractor opens the trustline again. `claim_held_share`, sent by
 *      an unrelated account, pays them.
 * Usage: node scripts/prove-held-share.mjs   (needs pnpm build and the deployer .env)
 */
import {
  Asset,
  Keypair,
  Operation,
  TransactionBuilder,
  Horizon,
  TESTNET_USDC_ISSUER,
  explorerTx,
  friendbotFund,
  fromE7,
} from "../packages/sdk/dist/index.js";
import { call, readDeployment, startApi, writeDeployment } from "./live-api.mjs";

const STEP = 25;
const log = (m) => console.log(`[held-share] ${m}`);
const assert = (ok, message) => {
  if (!ok) throw new Error(message);
};

const api = await startApi();
try {
  const post = (path, body) => call(api.base, "POST", path, body);
  const read = (path) => call(api.base, "GET", path);
  const health = await read("/api/health");
  const { horizonUrl, networkPassphrase } = readDeployment();
  const horizon = new Horizon.Server(horizonUrl);
  const usdc = new Asset("USDC", TESTNET_USDC_ISSUER);
  const send = async (signer, ...operations) => {
    const b = new TransactionBuilder(await horizon.loadAccount(signer.publicKey()), { fee: "10000", networkPassphrase }).setTimeout(60);
    for (const op of operations) b.addOperation(op);
    const tx = b.build();
    tx.sign(signer);
    return (await horizon.submitTransaction(tx)).hash;
  };

  const contractor = Keypair.random();
  const person = contractor.publicKey();
  const studio = Keypair.random();
  await Promise.all([person, studio.publicKey()].map((a) => friendbotFund(a)));
  for (const kp of [contractor, studio]) await send(kp, Operation.changeTrust({ asset: usdc }));

  const created = await post("/api/invoices/create", {
    reference: "Logo design (no USDC trustline)",
    currency: "EUR",
    amount: "2",
    pay: "USDC",
    milestones: [{ label: "Final files", bps: 10_000 }],
    splits: [
      { recipient: studio.publicKey(), bps: 7000 },
      { recipient: person, bps: 3000 },
    ],
  });
  const id = created.invoiceId;
  log(`create_invoice #${id} (${created.txHash})`);

  const closed = await send(contractor, Operation.changeTrust({ asset: usdc, limit: "0" }));
  log(`the contractor removed the USDC trustline (${closed})`);

  const funded = await post(`/api/invoices/${id}/fund-demo`, {});
  const released = await post(`/api/invoices/${id}/release`, { milestoneIndex: 0, mode: "demo" });
  const after = await read(`/api/invoices/${id}`);
  const held = after.heldShares?.[0];
  assert(after.invoice.status === "Completed" || after.invoice.status === "Released", `#${id} is ${after.invoice.status} after the approval`);
  assert(after.heldShares?.length === 1 && held.recipient === person && BigInt(held.amount) > 0n, `held shares: ${JSON.stringify(after.heldShares)}`);
  log(`approved (${released.txHash}); ${fromE7(held.amount)} USDC is kept for the contractor`);

  const opened = await send(contractor, Operation.changeTrust({ asset: usdc }));
  const balance = async () => (await horizon.loadAccount(person)).balances.find((b) => b.asset_code === "USDC").balance;
  const before = await balance();
  const claimed = await post(`/api/invoices/${id}/claim-held-share`, { recipient: person });
  const gained = BigInt(Math.round((Number(await balance()) - Number(before)) * 1e7));
  assert(gained === BigInt(held.amount), `the contractor received ${gained} stroops, expected ${held.amount}`);
  const rest = await read(`/api/invoices/${id}`);
  assert(!rest.heldShares?.length, "a share is still held after the claim");
  log(`claim_held_share (${claimed.txHash}): ${fromE7(held.amount)} USDC paid`);

  const dep = readDeployment();
  dep.proofs = [
    ...dep.proofs.filter((p) => p.step !== STEP),
    {
      step: STEP,
      title: `paidmark-escrow.claim_held_share #${id}: one of two recipients had no USDC trustline when the client approved, the other was paid at once, and ${fromE7(held.amount)} USDC waited in the contract until the trustline was open again`,
      txHash: claimed.txHash,
      ledger: claimed.tx.ledger,
      explorerUrl: explorerTx(claimed.txHash),
      cpuInstructions: claimed.tx.cpuInstructions,
      feeChargedStroops: claimed.tx.feeSponsoredStroops,
      feeBumped: claimed.tx.feeBumped,
      feeSource: claimed.tx.feeSource,
      innerSource: health.channelPublicKey,
      passkeyAuthEntries: 0,
      contract: "paidmark-escrow",
      invoiceId: id,
      recipient: person,
      heldStroops: String(held.amount),
      relatedTxs: [
        { label: "create_invoice", txHash: created.txHash },
        { label: "trustline removed", txHash: closed },
        { label: "deposit_for_invoice", txHash: funded.txHash },
        { label: "release_milestone", txHash: released.txHash },
        { label: "trustline opened", txHash: opened },
      ],
    },
  ];
  writeDeployment(dep);
  log(`recorded Proof #${STEP} in deployments/testnet.json`);
} catch (e) {
  console.error(`[held-share] FAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  api.stop();
}
