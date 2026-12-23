#!/usr/bin/env node
/**
 * Live USDC showcase invoice on the deployed escrow ("Bill in euros. Get
 * paid in USDC."), left Funded with 2 unreleased milestones for live testing:
 *
 *   1. Makes sure 2 receive-only classic accounts exist with a Circle Testnet
 *      USDC trustline (tax vault and studio ops for USDC splits; a USDC SAC
 *      transfer to a G... account needs a trustline, a C... account does not).
 *      They are Friendbot-funded, open the trustline and their keys are not
 *      kept, like the original tax vault and studio ops accounts.
 *   2. Starts the built API (sponsor and relayer from .env) and creates a
 *      5.00 EUR invoice settled in USDC: milestones 50/50, split 80/15/5 to the
 *      contractor passkey account and the 2 USDC vaults.
 *   3. Funds it with POST /api/invoices/:id/fund-demo: the sponsor buys the
 *      demo payer's missing USDC on the SDEX (XLM -> USDC, bounded sendMax),
 *      sends it by SAC transfer, and the demo payer passkey signs
 *      deposit_for_invoice to the invoice's W... address (fee-bumped).
 *   4. Simulates release_milestone for both milestones (0 XLM) to show every
 *      recipient can be paid and the split leaves 0 dust.
 *   5. Records the vault accounts, the invoice (payAsset USDC) and Proof #16
 *      in deployments/testnet.json.
 *
 * Usage: node scripts/create-usdc-showcase.mjs   (needs pnpm build and the deployer .env)
 */
import {
  Asset,
  Horizon,
  Keypair,
  Operation,
  TESTNET,
  TESTNET_USDC_ISSUER,
  TransactionBuilder,
  PaidmarkStellar,
  explorerTx,
  friendbotFund,
  fromE7,
  scv,
} from "../packages/sdk/dist/index.js";
import { call, readDeployment, startApi, writeDeployment } from "./live-api.mjs";

const REFERENCE = "EU Brand Retainer (USDC)";
const log = (m) => console.log(`[usdc-showcase] ${m}`);

async function hasUsdcTrustline(horizon, pub) {
  try {
    const acc = await horizon.loadAccount(pub);
    return acc.balances.some((b) => b.asset_code === "USDC" && b.asset_issuer === TESTNET_USDC_ISSUER);
  } catch {
    return false;
  }
}

/** A fresh Friendbot-funded G... account with a USDC trustline; the key is discarded. */
async function newUsdcVault(horizon, label) {
  const kp = Keypair.random();
  await friendbotFund(kp.publicKey());
  const acc = await horizon.loadAccount(kp.publicKey());
  const tx = new TransactionBuilder(acc, { fee: "10000", networkPassphrase: TESTNET.networkPassphrase })
    .addOperation(Operation.changeTrust({ asset: new Asset("USDC", TESTNET_USDC_ISSUER) }))
    .setTimeout(60)
    .build();
  tx.sign(kp);
  const res = await horizon.submitTransaction(tx);
  log(`${label} ${kp.publicKey()} opened a USDC trustline (${res.hash})`);
  return { publicKey: kp.publicKey(), trustlineTx: res.hash };
}

async function main() {
  const horizon = new Horizon.Server(TESTNET.horizonUrl);
  const dep = readDeployment();
  const setup = [];
  for (const [key, label] of [
    ["usdcTaxVault", "USDC tax vault"],
    ["usdcStudioOps", "USDC studio ops"],
  ]) {
    const existing = dep.accounts[key];
    if (existing && (await hasUsdcTrustline(horizon, existing))) {
      log(`${label} ${existing} already holds a USDC trustline`);
      continue;
    }
    const v = await newUsdcVault(horizon, label);
    dep.accounts[key] = v.publicKey;
    setup.push({ title: `Open a Circle Testnet USDC trustline on the ${label} (receive-only split recipient)`, txHash: v.trustlineTx, explorerUrl: explorerTx(v.trustlineTx) });
  }
  // The API reads the vaults from deployments/testnet.json for its default USDC split.
  writeDeployment(dep);

  const api = await startApi();
  try {
    const health = await call(api.base, "GET", "/api/health");
    log(`API on ${api.base}, sponsor ${health.sponsorPublicKey}`);
    const created = await call(api.base, "POST", "/api/invoices/create", {
      reference: REFERENCE,
      currency: "EUR",
      amount: "5",
      pay: "USDC",
      slippageBps: 150,
      expiryDays: 90,
      milestones: [
        { label: "Brand kit", bps: 5000 },
        { label: "Launch assets", bps: 5000 },
      ],
      splits: [
        { recipient: dep.accounts.contractorPasskeyAccount, bps: 8000 },
        { recipient: dep.accounts.usdcTaxVault, bps: 1500 },
        { recipient: dep.accounts.usdcStudioOps, bps: 500 },
      ],
    });
    const id = created.invoiceId;
    log(`created #${id} at ${created.muxedAddress} (tx ${created.txHash}); live quote ${fromE7(created.quote.pay_amount_stroops)} USDC`);

    const funded = await call(api.base, "POST", `/api/invoices/${id}/fund-demo`);
    log(`funded #${id}: ${fromE7(funded.fundedStroops)} USDC locked (deposit ${funded.txHash}, USDC top-up ${funded.topUpTxHash ?? "not needed"})`);

    const detail = await call(api.base, "GET", `/api/invoices/${id}`);
    const inv = detail.invoice;
    if (inv.status !== "Funded" || inv.pay_symbol !== "USDC" || inv.released.some(Boolean)) {
      throw new Error(`#${id} is ${inv.status} in ${inv.pay_symbol}, expected Funded USDC with 2 unreleased milestones`);
    }

    // Read-only release simulations (recording mode, nothing is signed or sent).
    const chain = new PaidmarkStellar({ rpcUrl: dep.rpcUrl });
    const escrow = dep.contracts.escrow.contractId;
    let simulatedPaid = 0n;
    for (const idx of [0, 1]) {
      const r = await chain.read(escrow, "release_milestone", [scv.u64(id), scv.u32(idx)]);
      const paid = r.value.payouts.reduce((a, p) => a + BigInt(p.amount), 0n);
      if (paid !== BigInt(r.value.payout_amount)) throw new Error(`milestone ${idx} split leaves dust: ${paid} vs ${r.value.payout_amount}`);
      simulatedPaid += paid;
      log(`release_milestone #${id} m${idx} simulates: ${r.value.payouts.map((p) => `${p.bps / 100}% ${p.amount}`).join(", ")} stroops`);
    }
    // Both simulations start from the unreleased invoice, so each rounds down on its own. On-chain the
    // last release takes the exact remaining balance, which is at most one stroop per milestone more.
    const remainder = BigInt(inv.funded_amount) - simulatedPaid;
    if (remainder < 0n || remainder >= BigInt(inv.milestones.length)) throw new Error(`simulated payouts ${simulatedPaid} differ from funded ${inv.funded_amount}`);

    const after = readDeployment();
    after.accounts = { ...after.accounts, usdcTaxVault: dep.accounts.usdcTaxVault, usdcStudioOps: dep.accounts.usdcStudioOps };
    after.invoices = [
      ...after.invoices.filter((i) => i.payAsset !== "USDC" || i.invoiceId === id),
      ...(after.invoices.some((i) => i.invoiceId === id) ? [] : [{ invoiceId: id, reference: REFERENCE, muxedAddress: inv.muxedAddress, expectedStatus: "Funded", payAsset: "USDC" }]),
    ];
    after.setupTransactions = [...after.setupTransactions, ...setup];
    after.usdcShowcase = {
      invoiceId: id,
      reference: REFERENCE,
      invoiceAmount: "5.00 EUR",
      settlementAsset: "USDC",
      payAssetSac: TESTNET.usdcSac,
      muxedAddress: inv.muxedAddress,
      fundedStroops: inv.funded_amount,
      lockedFxRateE7: inv.locked_fx_rate_e7,
      milestones: inv.milestones,
      splits: inv.splits,
      payer: inv.payer,
      createTx: created.txHash,
      fundingTx: funded.txHash,
      usdcTopUpTx: funded.topUpTxHash,
      releaseSimulationPaidStroops: simulatedPaid.toString(),
      proofStep: 16,
    };
    const proofs = after.proofs.filter((p) => p.step !== 16);
    proofs.push({
      step: 16,
      title: `paidmark-escrow.deposit_for_invoice #${id}: live USDC showcase, 5.00 EUR billed and paid in Circle Testnet USDC (SDEX top-up) to CAP-84 ${inv.muxedAddress}, passkey-signed, fee-bumped, left Funded with 2 unreleased milestones (80/15/5 split)`,
      txHash: funded.txHash,
      ledger: funded.tx.ledger,
      explorerUrl: explorerTx(funded.txHash),
      cpuInstructions: funded.tx.cpuInstructions,
      checkAuthCpuInstructions: funded.tx.checkAuthCpuInstructions,
      feeChargedStroops: funded.tx.feeSponsoredStroops,
      feeBumped: funded.tx.feeBumped,
      feeSource: funded.tx.feeSource,
      innerSource: health.channelPublicKey,
      passkeyAuthEntries: 1,
      contract: "paidmark-escrow",
      invoiceId: id,
      settlementAsset: "USDC",
      payAssetSac: TESTNET.usdcSac,
      muxedAddress: inv.muxedAddress,
      amountStroops: inv.funded_amount,
      relatedTxs: [
        { label: "create_invoice", txHash: created.txHash },
        ...(funded.topUpTxHash ? [{ label: "USDC SAC top-up (bought on the SDEX)", txHash: funded.topUpTxHash }] : []),
      ],
    });
    after.proofs = proofs;
    writeDeployment(after);
    log(`recorded #${id} (payAsset USDC) and Proof #16 in deployments/testnet.json`);
  } finally {
    api.stop();
  }
}

main().catch((e) => {
  console.error(`[usdc-showcase] FAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
