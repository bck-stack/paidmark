#!/usr/bin/env node
/**
 * Proves live cross-currency EUR -> USDC stablecoin settlement on Stellar Testnet:
 *   1. Acquires Testnet USDC on the deployer via SDEX (XLM -> USDC) if needed.
 *   2. Funds the demo passkey smart account (C-address, no trustline required) with Testnet USDC.
 *   3. Creates a 2.50 EUR invoice settled in USDC SAC (CBIEL...DAMA) with 50/50 milestones and 80/20 split.
 *   4. Funds the invoice to its CAP-84 W... address using WebAuthn secp256r1 + gasless FeeBumpTransaction.
 *   5. Releases both milestones (80% contractor passkey account, 20% studio deployer) with 0 stroop dust.
 *   6. Records Proof #12 (USDC deposit) and Proof #13 (USDC completed 0-dust split) in deployments/testnet.json.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Asset,
  Horizon,
  Keypair,
  Operation,
  TransactionBuilder,
  TESTNET,
  TESTNET_USDC_ISSUER,
  PaidmarkStellar,
  deriveInvoiceAddress,
  explorerTx,
  fromE7,
  importSoftwarePasskey,
  scv,
  signWithSoftwarePasskey,
  toE7,
} from "../packages/sdk/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IDENTITY = process.env.PAIDMARK_DEPLOYER_IDENTITY ?? "paidmark-dev";
const STELLAR = process.platform === "win32" ? "stellar.exe" : "stellar";

function loadDotEnv(path = join(ROOT, ".env")) {
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1];
    let val = m[2];
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

async function getUsdcBalance(horizon, pubkey) {
  const acc = await horizon.loadAccount(pubkey);
  const b = acc.balances.find((x) => x.asset_code === "USDC" && x.asset_issuer === TESTNET_USDC_ISSUER);
  return { acc, hasTrustline: Boolean(b), balance: b ? Number(b.balance) : 0 };
}

async function main() {
  loadDotEnv();
  const depPath = join(ROOT, "deployments", "testnet.json");
  const dep = JSON.parse(readFileSync(depPath, "utf8"));

  const deployerSecret = execFileSync(STELLAR, ["keys", "show", IDENTITY], { encoding: "utf8" }).trim();
  const deployer = Keypair.fromSecret(deployerSecret);
  const relayerSecret = process.env.PAIDMARK_CHANNEL_SECRET;
  const payerPasskeyB64 = process.env.PAIDMARK_DEMO_PAYER_PASSKEY;
  if (!relayerSecret || !payerPasskeyB64) {
    throw new Error("Missing PAIDMARK_CHANNEL_SECRET or PAIDMARK_DEMO_PAYER_PASSKEY in .env");
  }
  const relayer = Keypair.fromSecret(relayerSecret);
  const payerKey = await importSoftwarePasskey(JSON.parse(Buffer.from(payerPasskeyB64, "base64").toString("utf8")));
  const payerSigner = { kind: "passkey", sign: (payload) => signWithSoftwarePasskey(payerKey, payload) };

  const escrowId = dep.contracts.escrow.contractId;
  const payerAccount = dep.accounts.demoPayerPasskeyAccount;
  const contractorAccount = dep.accounts.contractorPasskeyAccount;
  const usdcAsset = new Asset("USDC", TESTNET_USDC_ISSUER);

  const horizon = new Horizon.Server(TESTNET.horizonUrl);
  const chain = new PaidmarkStellar();

  console.log("[usdc] checking deployer trustline and USDC balance...");
  let { acc, hasTrustline, balance } = await getUsdcBalance(horizon, deployer.publicKey());

  if (!hasTrustline) {
    console.log("[usdc] opening USDC trustline on deployer...");
    const tx = new TransactionBuilder(acc, { fee: "10000", networkPassphrase: TESTNET.networkPassphrase })
      .addOperation(Operation.changeTrust({ asset: usdcAsset }))
      .setTimeout(60)
      .build();
    tx.sign(deployer);
    const res = await horizon.submitTransaction(tx);
    console.log("[usdc] trustline opened:", res.hash);
    ({ acc, hasTrustline, balance } = await getUsdcBalance(horizon, deployer.publicKey()));
  }

  if (balance < 3.6) {
    console.log(`[usdc] deployer has ${balance} USDC; buying 4.00 USDC on Testnet SDEX with XLM...`);
    const tx = new TransactionBuilder(acc, { fee: "20000", networkPassphrase: TESTNET.networkPassphrase })
      .addOperation(
        Operation.pathPaymentStrictReceive({
          sendAsset: Asset.native(),
          sendMax: "40",
          destination: deployer.publicKey(),
          destAsset: usdcAsset,
          destAmount: "4.0000000",
          path: [],
        }),
      )
      .setTimeout(60)
      .build();
    tx.sign(deployer);
    const res = await horizon.submitTransaction(tx);
    console.log("[usdc] SDEX buy succeeded:", res.hash);
    ({ balance } = await getUsdcBalance(horizon, deployer.publicKey()));
    console.log("[usdc] deployer USDC balance now:", balance);
  }

  const payerUsdcBefore = await chain.tokenBalance(TESTNET.usdcSac, payerAccount);
  console.log("[usdc] demo passkey account USDC balance before:", fromE7(payerUsdcBefore));
  if (payerUsdcBefore < toE7("3.5")) {
    const topup = toE7("3.5") - payerUsdcBefore;
    console.log(`[usdc] transferring ${fromE7(topup)} USDC to passkey account ${payerAccount}...`);
    const tf = await chain.transfer(TESTNET.usdcSac, deployer, payerAccount, topup);
    console.log("[usdc] funded passkey account:", tf.hash);
  }

  const expiry = Math.floor(Date.now() / 1000) + 30 * 86_400;
  const milestones = scv.vec([
    scv.struct({ label: scv.string("Delivery"), bps: scv.u32(5000) }),
    scv.struct({ label: scv.string("Sign-off"), bps: scv.u32(5000) }),
  ]);
  const splits = scv.vec([
    scv.struct({ recipient: scv.address(contractorAccount), bps: scv.u32(8000) }),
    scv.struct({ recipient: scv.address(deployer.publicKey()), bps: scv.u32(2000) }),
  ]);

  console.log("[usdc] creating 2.50 EUR -> USDC invoice on paidmark-escrow...");
  const cRes = await chain.invoke({
    source: deployer,
    contractId: escrowId,
    method: "create_invoice",
    args: [
      scv.address(deployer.publicKey()),
      scv.option(null),
      scv.string("EU Advisory Sprint (USDC)"),
      scv.symbol("EUR"),
      scv.i128(toE7("2.5")),
      scv.address(TESTNET.usdcSac),
      scv.symbol("USDC"),
      scv.vec([]),
      scv.u32(150),
      scv.u64(expiry),
      milestones,
      splits,
      scv.struct({ arbiter: scv.option(null), decision_secs: scv.u64(14 * 86_400), undecided_bps: scv.u32(5000) }),
      scv.struct({ early_until: scv.u64(0), early_bps: scv.u32(0), due_ts: scv.u64(0), late_bps: scv.u32(0) }),
      scv.option(null),
    ],
  });
  const invoiceId = Number(cRes.returnValue);
  const muxedW = deriveInvoiceAddress(escrowId, invoiceId);
  console.log(`[usdc] created invoice #${invoiceId} at ${muxedW} (tx ${cRes.hash})`);

  const quoteVal = (await chain.read(escrowId, "quote_invoice", [scv.u64(invoiceId), scv.symbol("USDC")])).value;
  const payStroops = BigInt(quoteVal.pay_amount_stroops);
  console.log(`[usdc] live Reflector fiat EUR/USD and USDC quote: 2.50 EUR = ${fromE7(payStroops)} USDC`);

  console.log(`[usdc] funding invoice #${invoiceId} via passkey secp256r1 + FeeBumpTransaction...`);
  const depRes = await chain.invoke({
    source: relayer,
    feeBump: deployer,
    contractId: escrowId,
    method: "deposit_for_invoice",
    args: [scv.address(payerAccount), scv.address(muxedW), scv.i128(payStroops), scv.symbol("USDC")],
    signers: { [payerAccount]: payerSigner },
  });
  console.log(`[usdc] funded! tx=${depRes.hash} cpu=${depRes.cpuInstructions} checkAuthCpu=${depRes.checkAuthCpuInstructions}`);

  console.log("[usdc] releasing milestone 0 (50%) via passkey + FeeBump...");
  const rel0 = await chain.invoke({
    source: relayer,
    feeBump: deployer,
    contractId: escrowId,
    method: "release_milestone",
    args: [scv.u64(invoiceId), scv.u32(0), scv.option(null)],
    signers: { [payerAccount]: payerSigner },
  });
  console.log(`[usdc] milestone 0 released! tx=${rel0.hash}`);

  console.log("[usdc] releasing milestone 1 (50%) via passkey + FeeBump...");
  const rel1 = await chain.invoke({
    source: relayer,
    feeBump: deployer,
    contractId: escrowId,
    method: "release_milestone",
    args: [scv.u64(invoiceId), scv.u32(1), scv.option(null)],
    signers: { [payerAccount]: payerSigner },
  });
  const inv = (await chain.read(escrowId, "get_invoice", [scv.u64(invoiceId)])).value;
  const paid =
    rel0.returnValue.payouts.reduce((a, p) => a + BigInt(p.amount), 0n) +
    rel1.returnValue.payouts.reduce((a, p) => a + BigInt(p.amount), 0n);
  if (paid !== BigInt(inv.funded_amount)) {
    throw new Error(`USDC split mismatch: paid ${paid} vs funded ${inv.funded_amount}`);
  }
  console.log(`[usdc] milestone 1 released! status=${inv.status} funded=${fromE7(inv.funded_amount)} USDC paid=${fromE7(paid)} USDC (0 dust!) tx=${rel1.hash}`);

  const proofs = dep.proofs.filter((p) => p.step !== 12 && p.step !== 13);
  proofs.push({
    step: 12,
    title: `paidmark-escrow.deposit_for_invoice #${invoiceId}: live Testnet USDC stablecoin (CBIEL...DAMA) paid for 2.50 EUR invoice to CAP-84 ${muxedW}, passkey-signed, fee-bumped`,
    txHash: depRes.hash,
    ledger: depRes.ledger,
    explorerUrl: explorerTx(depRes.hash),
    cpuInstructions: depRes.cpuInstructions,
    checkAuthCpuInstructions: depRes.checkAuthCpuInstructions,
    feeChargedStroops: depRes.feeChargedStroops,
    feeBumped: depRes.feeBumped,
    feeSource: depRes.feeSource,
    innerSource: depRes.innerSource,
    passkeyAuthEntries: depRes.passkeyAuthEntries,
    contract: "paidmark-escrow",
    invoiceId,
    settlementAsset: "USDC",
    payAssetSac: TESTNET.usdcSac,
    muxedAddress: muxedW,
    amountStroops: payStroops.toString(),
  });
  proofs.push({
    step: 13,
    title: `paidmark-escrow.release_milestone #${invoiceId} final milestone: live USDC stablecoin invoice Completed, 80/20 split to passkey contractor + studio with 0 stroop dust`,
    txHash: rel1.hash,
    ledger: rel1.ledger,
    explorerUrl: explorerTx(rel1.hash),
    cpuInstructions: rel1.cpuInstructions,
    checkAuthCpuInstructions: rel1.checkAuthCpuInstructions,
    feeChargedStroops: rel1.feeChargedStroops,
    feeBumped: rel1.feeBumped,
    feeSource: rel1.feeSource,
    innerSource: rel1.innerSource,
    passkeyAuthEntries: rel1.passkeyAuthEntries,
    contract: "paidmark-escrow",
    invoiceId,
    settlementAsset: "USDC",
    payAssetSac: TESTNET.usdcSac,
    status: inv.status,
    fundedStroops: inv.funded_amount,
    paidOutStroops: paid.toString(),
    receipt: rel1.returnValue,
  });
  dep.proofs = proofs;
  writeFileSync(depPath, JSON.stringify(dep, null, 2) + "\n", "utf8");
  console.log("[usdc] updated deployments/testnet.json with Proof #12 and Proof #13!");
}

main().catch((err) => {
  console.error("[usdc] FAILED:", err);
  process.exit(1);
});
