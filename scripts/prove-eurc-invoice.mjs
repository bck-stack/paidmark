#!/usr/bin/env node
/**
 * Live EUR -> EURC settlement at face value on Stellar Testnet, through the
 * API a visitor uses:
 *   1. Creates a 2.00 EUR invoice settled in Circle Testnet EURC. The quote
 *      must be exactly 2.0000000 EURC: no oracle price is involved.
 *   2. Funds it from the demo payer passkey (test EURC from the sponsor's
 *      stock, which comes from https://faucet.circle.com).
 *   3. Releases both milestones: 80/15/5 to the demo studio, 0 dust.
 *   4. Records Proof #22 (payment) and Proof #23 (final split) in
 *      deployments/testnet.json.
 *
 * Usage: node scripts/prove-eurc-invoice.mjs   (needs pnpm build and the deployer .env)
 */
import { TESTNET, explorerTx, fromE7, toE7 } from "../packages/sdk/dist/index.js";
import { call, readDeployment, startApi, writeDeployment } from "./live-api.mjs";

const FACE = toE7("2");
const log = (m) => console.log(`[eurc] ${m}`);

const api = await startApi();
try {
  const health = await call(api.base, "GET", "/api/health");
  const created = await call(api.base, "POST", "/api/invoices/create", {
    reference: "EU Advisory Sprint (EURC)",
    currency: "EUR",
    amount: "2",
    pay: "EURC",
    slippageBps: 0,
    expiryDays: 30,
    milestones: [
      { label: "Delivery", bps: 5000 },
      { label: "Sign-off", bps: 5000 },
    ],
  });
  const id = created.invoiceId;
  if (BigInt(created.quote.pay_amount_stroops) !== FACE) throw new Error(`2 EUR was quoted at ${created.quote.pay_amount_stroops} stroops of EURC, expected ${FACE}`);
  log(`created #${id} (tx ${created.txHash}): 2.00 EUR = ${fromE7(created.quote.pay_amount_stroops)} EURC`);

  const funded = await call(api.base, "POST", `/api/invoices/${id}/fund-demo`);
  if (BigInt(funded.fundedStroops) !== FACE) throw new Error(`funded ${funded.fundedStroops}, expected ${FACE}`);
  log(`funded #${id} (tx ${funded.txHash}, EURC sent to the payer ${funded.topUpTxHash ?? "not needed"})`);

  const releases = [];
  for (const milestoneIndex of [0, 1]) {
    releases.push(await call(api.base, "POST", `/api/invoices/${id}/release`, { milestoneIndex, mode: "demo" }));
    log(`released milestone ${milestoneIndex} (tx ${releases.at(-1).txHash})`);
  }
  const paid = releases.flatMap((r) => r.receipt.payouts).reduce((a, p) => a + BigInt(p.amount), 0n);
  const { invoice } = await call(api.base, "GET", `/api/invoices/${id}`);
  if (invoice.status !== "Completed" || paid !== FACE) throw new Error(`#${id} is ${invoice.status} with ${paid} of ${FACE} stroops paid out`);

  const proof = (step, title, r, extra) => ({
    step,
    title,
    txHash: r.txHash,
    ledger: r.tx.ledger,
    explorerUrl: explorerTx(r.txHash),
    cpuInstructions: r.tx.cpuInstructions,
    checkAuthCpuInstructions: r.tx.checkAuthCpuInstructions,
    feeChargedStroops: r.tx.feeSponsoredStroops,
    feeBumped: r.tx.feeBumped,
    feeSource: r.tx.feeSource,
    innerSource: health.channelPublicKey,
    passkeyAuthEntries: 1,
    contract: "paidmark-escrow",
    invoiceId: id,
    settlementAsset: "EURC",
    payAssetSac: TESTNET.eurcSac,
    ...extra,
  });
  const dep = readDeployment();
  dep.proofs = [
    ...dep.proofs.filter((p) => p.step !== 22 && p.step !== 23),
    proof(22, `paidmark-escrow.deposit_for_invoice #${id}: a 2.00 EUR invoice paid with exactly 2.0000000 Circle Testnet EURC, no exchange rate, passkey-signed, fee-bumped`, funded, {
      muxedAddress: created.muxedAddress,
      amountStroops: funded.fundedStroops,
      relatedTxs: [
        { label: "create_invoice", txHash: created.txHash },
        ...(funded.topUpTxHash ? [{ label: "EURC SAC transfer to the payer", txHash: funded.topUpTxHash }] : []),
      ],
    }),
    proof(23, `paidmark-escrow.release_milestone #${id} final milestone: EURC invoice Completed, 80/15/5 split of exactly 2.0000000 EURC with 0 stroop dust`, releases[1], {
      status: invoice.status,
      fundedStroops: invoice.funded_amount,
      paidOutStroops: paid.toString(),
      receipt: releases[1].receipt,
      relatedTxs: [{ label: "release_milestone 0", txHash: releases[0].txHash }],
    }),
  ];
  writeDeployment(dep);
  log("recorded Proof #22 and Proof #23 in deployments/testnet.json");
} catch (e) {
  console.error(`[eurc] FAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  api.stop();
}
