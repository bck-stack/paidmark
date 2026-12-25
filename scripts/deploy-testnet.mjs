#!/usr/bin/env node
/**
 * Deploys the 5 Paidmark contracts to Stellar Testnet and records live proof
 * transactions in deployments/testnet.json: proofs 1 to 11, Proof #14
 * (CAP-71 guardian recovery: `propose_recovery` authorized by the guardian
 * through `delegate_auth`, and `finish_recovery` after the account's waiting
 * time), Proof #17 (`refund_unallocated_deposit`
 * of an underpaid direct W... transfer, single-use tx_ref), Proof #18
 * (`requote_invoice`) and Proofs #19 and #20 (a plain transfer to a deposit
 * box locked by an unrelated account, and a late one returned to its payer) and
 * Proof #21 (a delivery with the file's SHA-256, disputed by the client and
 * refunded in full by the arbiter). Added afterwards: 12 and 13 (USDC) by
 * scripts/prove-usdc-invoice.mjs, 15 by prove-passkey-seller.mjs, 16 by
 * create-usdc-showcase.mjs, 22 and 23 (EURC) by prove-eurc-invoice.mjs.
 *
 * Three separate demo keys (role separation):
 * - PAIDMARK_SPONSOR_SECRET: fee source of every FeeBumpTransaction (and the
 *   Testnet demo faucet); no contract role,
 * - PAIDMARK_ARBITER_SECRET: the escrow `arbiter` (reconcile, unallocated
 *   refunds, dispute resolution),
 * - PAIDMARK_GUARDIAN_SECRET: the CAP-71 demo recovery guardian
 *   (`propose_recovery` only).
 * The sponsor, relayer channel, external payer and demo payer keys are reused from an
 * existing .env; the arbiter and guardian keys are generated once and kept.
 *
 * paidmark-fx-guard reads four oracles: the Reflector crypto feed (XLM,
 * USDC) and fiat feed (real EUR/USD), and as second sources the Chainlink
 * proxy (EUR) and the RedStone adapter (XLM, USDC), with OracleDivergence
 * beyond 200 bps.
 *
 * Usage: node scripts/deploy-testnet.mjs [--skip-build]
 *
 * The deployer is the Stellar CLI identity named by PAIDMARK_DEPLOYER_IDENTITY
 * (default: paidmark-dev). Its secret is read in memory from
 * `stellar keys show` and never written anywhere. Freshly generated Testnet
 * helper keys (sponsor, relayer, demo payer passkey) are written only to the
 * gitignored .env file so the API can operate the demo.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Horizon,
  Keypair,
  Operation,
  TransactionBuilder,
  TESTNET,
  PaidmarkStellar,
  RECOVERY_TRIAL_SECS,
  createSoftwarePasskey,
  deriveDepositBoxAddress,
  deriveInvoiceAddress,
  explorerContract,
  explorerTx,
  exportSoftwarePasskey,
  friendbotFund,
  fromE7,
  bytesToHex,
  buildWebAuthnSigScVal,
  hexToBytes,
  importSoftwarePasskey,
  rpIdHash,
  scv,
  signWithSoftwarePasskey,
  toE7,
} from "../packages/sdk/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WASM_DIR = join(ROOT, "target", "wasm32v1-none", "release");
const IDENTITY = process.env.PAIDMARK_DEPLOYER_IDENTITY ?? "paidmark-dev";
const STALENESS_SECS = 900;
/** Reflector fiat feed window (it publishes every 5 minutes). */
const FIAT_STALENESS_SECS = 3_600;
/** RedStone: XLM and dollar coins arrive after 6 hours at most, measured over a week. */
const SECONDARY_STALENESS_SECS = 43_200;
/** Chainlink's EUR price has a round every 24 hours to the minute, plus one hour of room. */
const EUR_SECONDARY_STALENESS_SECS = 90_000;
const MAX_DEVIATION_BPS = 200;
const DEPEG_BPS = 200;
const REFLECTOR_FIAT_ORACLE = "CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W";
const CHAINLINK_PROXY = "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4";
const REDSTONE_ADAPTER = "CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3";
const CCTP = {
  domain: 27,
  tokenMessengerMinter: "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP",
  messageTransmitter: "CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY",
  cctpForwarder: "CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ",
};
const TEST_ANCHOR = {
  domain: "testanchor.stellar.org",
  webAuthForContractsEndpoint: "https://testanchor.stellar.org/sep45/auth",
  webAuthContractId: "CD3LA6RKF5D2FN2R2L57MWXLBRSEWWENE74YBEFZSSGNJRJGICFGQXMX",
  transferServerSep24: "https://testanchor.stellar.org/sep24",
};
const SLIPPAGE_BPS = 150;
const INVOICE_EUR = "25";
/** RP ID of the server-held demo passkeys; their accounts pin SHA-256 of it. */
const DEMO_RP_ID = "paidmark.local";
const PHISHING_RP_ID = "paidmark-login.evil";
const STELLAR = process.platform === "win32" ? "stellar.exe" : "stellar";

const log = (...a) => console.log("[deploy]", ...a);

/** KEY=VALUE pairs of the local .env (values are kept in memory only, never printed). */
function readEnvFile() {
  const file = join(ROOT, ".env");
  const out = new Map();
  if (!existsSync(file)) return out;
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(raw.trim());
    if (m) out.set(m[1], m[2].replace(/^["']|["']$/g, ""));
  }
  return out;
}

/** The keypair stored under `name` in .env, or a fresh one. */
function keyFromEnv(env, name) {
  const s = env.get(name);
  if (s) {
    try {
      return { kp: Keypair.fromSecret(s), reused: true };
    } catch {
      /* malformed: replace it */
    }
  }
  return { kp: Keypair.random(), reused: false };
}

function cli(args, { capture = true } = {}) {
  const r = spawnSync(STELLAR, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    throw new Error(`stellar ${args.slice(0, 3).join(" ")} failed:\n${r.stderr}\n${r.stdout}`);
  }
  const hashes = [...(r.stderr + "\n" + r.stdout).matchAll(/\b([0-9a-f]{64})\b/g)].map((m) => m[1]);
  return { stdout: capture ? r.stdout.trim() : "", stderr: r.stderr, hashes };
}

function lastLine(s) {
  return s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? "";
}

const MIN_DEPLOYER_XLM = 9_000;
/** Upper bound of the Testnet upload fee per Wasm byte seen in December 2026 (about 0.19 XLM). */
const UPLOAD_XLM_PER_BYTE = 0.25;

async function nativeBalance(publicKey) {
  const res = await fetch(`${TESTNET.horizonUrl}/accounts/${publicKey}`);
  if (!res.ok) return 0;
  const j = await res.json();
  return Number(j.balances.find((b) => b.asset_type === "native")?.balance ?? 0);
}

/**
 * Testnet Wasm uploads are priced by code size (about 0.19 XLM per byte in
 * December 2026). If the deployer is low, fund a throwaway account with
 * Friendbot and merge it into the deployer. Testnet only.
 */
async function ensureDeployerFunds(deployer, minXlm = MIN_DEPLOYER_XLM) {
  let balance = await nativeBalance(deployer.publicKey());
  log(`deployer balance ${balance.toFixed(2)} XLM (need ${minXlm.toFixed(0)})`);
  while (balance < minXlm) {
    const temp = Keypair.random();
    await friendbotFund(temp.publicKey());
    const acct = await new Horizon.Server(TESTNET.horizonUrl).loadAccount(temp.publicKey());
    const tx = new TransactionBuilder(acct, { fee: "1000", networkPassphrase: TESTNET.networkPassphrase })
      .addOperation(Operation.accountMerge({ destination: deployer.publicKey() }))
      .setTimeout(60)
      .build();
    tx.sign(temp);
    await new Horizon.Server(TESTNET.horizonUrl).submitTransaction(tx);
    balance = await nativeBalance(deployer.publicKey());
    log(`merged a Friendbot-funded Testnet account into the deployer: ${balance.toFixed(2)} XLM`);
  }
}

async function main() {
  const skipBuild = process.argv.includes("--skip-build");
  const deployerPublic = execFileSync(STELLAR, ["keys", "address", IDENTITY], { encoding: "utf8" }).trim();
  const deployer = Keypair.fromSecret(
    execFileSync(STELLAR, ["keys", "show", IDENTITY], { encoding: "utf8" }).trim(),
  );
  if (deployer.publicKey() !== deployerPublic) throw new Error("identity mismatch");
  log(`deployer ${deployerPublic} (${IDENTITY})`);

  const chain = new PaidmarkStellar({ readSource: deployerPublic });
  const latest = await chain.latestLedger();
  if (latest.protocolVersion < 30) throw new Error(`Testnet protocol is ${latest.protocolVersion}, need 30`);
  log(`Testnet protocol ${latest.protocolVersion}, ledger ${latest.sequence}`);

  await ensureDeployerFunds(deployer);

  if (!skipBuild) {
    log("building WASM with stellar contract build");
    cli(["contract", "build"], { capture: false });
  }

  const proofs = [];
  const setupTxs = [];
  const record = (step, title, r, extra = {}) => {
    const p = {
      step,
      title,
      txHash: r.hash,
      ledger: r.ledger,
      explorerUrl: explorerTx(r.hash),
      cpuInstructions: r.cpuInstructions,
      checkAuthCpuInstructions: r.checkAuthCpuInstructions,
      resourceFeeStroops: r.resourceFeeStroops,
      feeChargedStroops: r.feeChargedStroops,
      feeBumped: r.feeBumped,
      feeSource: r.feeSource,
      innerSource: r.innerSource,
      passkeyAuthEntries: r.passkeyAuthEntries,
      ...extra,
    };
    proofs.push(p);
    log(`proof ${step}: ${title} -> ${r.hash} (ledger ${r.ledger}, cpu ${r.cpuInstructions})`);
    return p;
  };
  const setup = (title, r, extra = {}) => {
    setupTxs.push({ title, txHash: r.hash, ledger: r.ledger, explorerUrl: explorerTx(r.hash), ...extra });
    log(`setup: ${title} -> ${r.hash}`);
  };

  /* -------- 1. upload + deploy contracts -------- */
  const upload = async (name) => {
    const wasm = join(WASM_DIR, `${name}.wasm`);
    if (!existsSync(wasm)) throw new Error(`missing ${wasm}; run stellar contract build`);
    // Upload rent scales with code size (a 28 KB escrow simulated about
    // 5,400 XLM), so top up before every upload, not only once at start.
    await ensureDeployerFunds(deployer, Math.ceil(readFileSync(wasm).length * UPLOAD_XLM_PER_BYTE) + 1_500);
    const r = cli(["contract", "upload", "--wasm", wasm, "--source", IDENTITY, "--network", "testnet"]);
    const hash = lastLine(r.stdout);
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`unexpected upload output: ${r.stdout}`);
    const txHash = r.hashes.find((h) => h !== hash) ?? null;
    log(`uploaded ${name}: wasm ${hash}${txHash ? ` (tx ${txHash})` : " (already on ledger)"}`);
    return { wasmHash: hash, uploadTx: txHash, sizeBytes: readFileSync(wasm).length };
  };
  const deploy = (wasmHash, ctorArgs) => {
    const r = cli([
      "contract",
      "deploy",
      "--wasm-hash",
      wasmHash,
      "--source",
      IDENTITY,
      "--network",
      "testnet",
      "--",
      ...ctorArgs,
    ]);
    const id = lastLine(r.stdout);
    if (!/^C[A-Z2-7]{55}$/.test(id)) throw new Error(`unexpected deploy output: ${r.stdout}`);
    return { contractId: id, deployTx: r.hashes.find((h) => h !== wasmHash) ?? null };
  };

  const fxWasm = await upload("paidmark_fx_guard");
  const accountWasm = await upload("paidmark_passkey_account");
  const factoryWasm = await upload("paidmark_account_factory");
  const escrowWasm = await upload("paidmark_escrow");
  // Never deployed here: the escrow creates one instance per invoice and payer.
  const boxWasm = await upload("paidmark_deposit_box");
  await ensureDeployerFunds(deployer);

  const fx = deploy(fxWasm.wasmHash, [
    "--config",
    JSON.stringify({
      admin: deployerPublic,
      crypto_oracle: TESTNET.reflectorOracle,
      fiat_oracle: REFLECTOR_FIAT_ORACLE,
      secondary_oracle: REDSTONE_ADAPTER,
      eur_secondary_oracle: CHAINLINK_PROXY,
      max_staleness_secs: STALENESS_SECS,
      fiat_max_staleness_secs: FIAT_STALENESS_SECS,
      secondary_max_staleness_secs: SECONDARY_STALENESS_SECS,
      eur_secondary_window_secs: EUR_SECONDARY_STALENESS_SECS,
      depeg_tolerance_bps: DEPEG_BPS,
      max_deviation_bps: MAX_DEVIATION_BPS,
    }),
  ]);
  log(`fx-guard ${fx.contractId}`);
  const factory = deploy(factoryWasm.wasmHash, ["--admin", deployerPublic, "--account_wasm_hash", accountWasm.wasmHash]);
  log(`account-factory ${factory.contractId}`);
  // Three separate role keys. The arbiter exists before the escrow because
  // it is a constructor argument: the only party allowed to reconcile plain
  // transfers (with a verified tx_ref), refund unallocated deposits and
  // resolve milestone disputes.
  const envFile = readEnvFile();
  const sponsorKey = keyFromEnv(envFile, "PAIDMARK_SPONSOR_SECRET");
  const relayerKey = keyFromEnv(envFile, "PAIDMARK_CHANNEL_SECRET");
  const arbiterKey = keyFromEnv(envFile, "PAIDMARK_ARBITER_SECRET");
  const guardianKey = keyFromEnv(envFile, "PAIDMARK_GUARDIAN_SECRET");
  const externalKey = keyFromEnv(envFile, "PAIDMARK_EXTERNAL_PAYER_SECRET");
  const sponsor = sponsorKey.kp;
  const relayer = relayerKey.kp;
  const arbiter = arbiterKey.kp;
  const guardian = guardianKey.kp;
  const externalPayer = externalKey.kp;
  if (new Set([sponsor.publicKey(), arbiter.publicKey(), guardian.publicKey()]).size !== 3) {
    throw new Error("the fee sponsor, escrow arbiter and recovery guardian keys must be three different keys");
  }
  for (const [name, k] of [["fee sponsor", sponsorKey], ["relayer channel", relayerKey], ["escrow arbiter", arbiterKey], ["recovery guardian", guardianKey], ["external payer", externalKey]]) {
    log(`${name}: ${k.kp.publicKey()} (${k.reused ? "reused from .env" : "generated"})`);
  }
  // Persist freshly generated keys before the escrow names the arbiter, so a
  // failure later in this run cannot orphan the deployed arbiter role.
  const fresh = [["PAIDMARK_SPONSOR_SECRET", sponsorKey], ["PAIDMARK_CHANNEL_SECRET", relayerKey], ["PAIDMARK_ARBITER_SECRET", arbiterKey], ["PAIDMARK_GUARDIAN_SECRET", guardianKey], ["PAIDMARK_EXTERNAL_PAYER_SECRET", externalKey]].filter(([, k]) => !k.reused);
  if (fresh.length) {
    for (const [name, k] of fresh) envFile.set(name, k.kp.secret());
    const head = "# Generated by scripts/deploy-testnet.mjs. Testnet only. Never commit this file.";
    writeFileSync(join(ROOT, ".env"), [head, ...[...envFile].map(([k, v]) => `${k}=${v}`)].join("\n") + "\n");
    log(`saved ${fresh.length} new role key(s) to .env (gitignored)`);
  }
  const taxVault = Keypair.random();
  const studioOps = Keypair.random();
  const escrow = deploy(escrowWasm.wasmHash, ["--admin", deployerPublic, "--fx_guard", fx.contractId, "--arbiter", arbiter.publicKey(), "--deposit_box_wasm", boxWasm.wasmHash]);
  log(`escrow ${escrow.contractId} (arbiter ${arbiter.publicKey()}, not the fee sponsor)`);

  /* -------- 2. helper Testnet accounts -------- */
  for (const [name, kp] of [
    ["relayer", relayer],
    ["api sponsor", sponsor],
    ["escrow arbiter", arbiter],
    ["recovery guardian", guardian],
    ["tax vault", taxVault],
    ["studio ops", studioOps],
    ["external payer", externalPayer],
  ]) {
    await friendbotFund(kp.publicKey());
    log(`friendbot funded ${name} ${kp.publicKey()}`);
  }

  setup(
    "Register XLM native SAC as escrow settlement token",
    await chain.invoke({
      source: deployer,
      contractId: escrow.contractId,
      method: "set_pay_token",
      args: [scv.symbol("XLM"), scv.address(TESTNET.nativeSac)],
    }),
  );
  setup(
    "Register Testnet USDC SAC as escrow settlement token",
    await chain.invoke({
      source: deployer,
      contractId: escrow.contractId,
      method: "set_pay_token",
      args: [scv.symbol("USDC"), scv.address(TESTNET.usdcSac)],
    }),
  );
  setup(
    "Register Testnet EURC SAC as escrow settlement token",
    await chain.invoke({
      source: deployer,
      contractId: escrow.contractId,
      method: "set_pay_token",
      args: [scv.symbol("EURC"), scv.address(TESTNET.eurcSac)],
    }),
  );

  /* -------- Tx 1: live Reflector quote -------- */
  const amountE7 = toE7(INVOICE_EUR);
  const quoteTx = await chain.invoke({
    source: deployer,
    contractId: fx.contractId,
    method: "quote_settlement",
    args: [scv.symbol("EUR"), scv.i128(amountE7), scv.symbol("XLM")],
  });
  const q = quoteTx.returnValue;
  const fxHealth0 = (await chain.read(fx.contractId, "health")).value;
  record(1, "paidmark-fx-guard.quote_settlement: 25 EUR to XLM from the live Reflector fiat EUR/USD rate and the Reflector XLM price, cross-checked against Chainlink and RedStone", quoteTx, {
    contract: "paidmark-fx-guard",
    quote: q,
    chainlink: {
      eurUsdE7: fxHealth0.secondary_eur_usd_e7,
      eurDeviationBps: fxHealth0.eur_deviation_bps,
      fresh: fxHealth0.secondary_eur_fresh,
    },
    redstone: {
      xlmUsdE7: fxHealth0.secondary_xlm_usd_e7,
      xlmDeviationBps: fxHealth0.xlm_deviation_bps,
      maxDeviationBps: fxHealth0.max_deviation_bps,
      fresh: fxHealth0.secondary_fresh,
      diverged: fxHealth0.diverged,
    },
    summary: `25 EUR = ${fromE7(q.pay_amount_stroops, 7)} XLM (fiat EUR/USD $${fromE7(q.invoice_price_e7, 4)}, XLM $${fromE7(q.pay_usd_e7, 4)}; Chainlink EUR $${fromE7(fxHealth0.secondary_eur_usd_e7, 4)}, ${fxHealth0.eur_deviation_bps} bps apart; RedStone XLM $${fromE7(fxHealth0.secondary_xlm_usd_e7, 4)}, ${fxHealth0.xlm_deviation_bps} bps apart)`,
  });

  /* -------- Tx 2 / 3: passkey smart accounts via factory (fee-bumped) -------- */
  // The demo payer key survives a redeploy, so a running server only needs the
  // new account address, which it reads from deployments/testnet.json.
  const storedPayerKey = envFile.get("PAIDMARK_DEMO_PAYER_PASSKEY");
  const payerKey = storedPayerKey
    ? await importSoftwarePasskey(JSON.parse(Buffer.from(storedPayerKey, "base64").toString("utf8")))
    : await createSoftwarePasskey(DEMO_RP_ID);
  if (payerKey.rpId !== DEMO_RP_ID) throw new Error(`the demo payer passkey in .env is for ${payerKey.rpId}, not ${DEMO_RP_ID}`);
  const contractorKey = await createSoftwarePasskey(DEMO_RP_ID);
  const pinnedRpIdHash = await rpIdHash(DEMO_RP_ID);
  const rules = scv.accountRules({ guardian: null, recoveryDelaySecs: 0, rpIdHash: pinnedRpIdHash, requireVerification: false });
  const deployAccount = (pk) =>
    chain.invoke({
      source: relayer,
      feeBump: deployer,
      contractId: factory.contractId,
      method: "deploy_passkey_account",
      args: [scv.bytes(pk.credentialId), scv.bytes(pk.publicKey), rules],
    });
  const payerDeploy = await deployAccount(payerKey);
  const payerAccount = payerDeploy.returnValue;
  record(2, `paidmark-account-factory.deploy_passkey_account: demo payer passkey smart account pinned to RP ID ${DEMO_RP_ID} (sponsored fee bump)`, payerDeploy, {
    contract: "paidmark-account-factory",
    account: payerAccount,
    credentialIdHex: bytesToHex(payerKey.credentialId),
    publicKeyHex: bytesToHex(payerKey.publicKey),
    rpId: DEMO_RP_ID,
    rpIdHash: bytesToHex(pinnedRpIdHash),
  });
  const contractorDeploy = await deployAccount(contractorKey);
  const contractorAccount = contractorDeploy.returnValue;
  record(3, `paidmark-account-factory.deploy_passkey_account: contractor passkey smart account pinned to RP ID ${DEMO_RP_ID} (sponsored fee bump)`, contractorDeploy, {
    contract: "paidmark-account-factory",
    account: contractorAccount,
    credentialIdHex: bytesToHex(contractorKey.credentialId),
    publicKeyHex: bytesToHex(contractorKey.publicKey),
    rpId: DEMO_RP_ID,
    rpIdHash: bytesToHex(pinnedRpIdHash),
  });
  for (const account of [payerAccount, contractorAccount]) {
    const signer = (await chain.read(account, "get_signer")).value;
    if (signer.rp_id_hash !== bytesToHex(pinnedRpIdHash)) throw new Error(`${account} is not pinned to ${DEMO_RP_ID}`);
  }
  const predicted = (
    await chain.read(factory.contractId, "predict_address", [scv.bytes(payerKey.credentialId), scv.bytes(payerKey.publicKey), rules])
  ).value;
  if (predicted !== payerAccount) throw new Error("predict_address(credential_id, public_key, rules) does not match the deployed account");
  const strangersRules = scv.accountRules({ guardian: relayer.publicKey(), recoveryDelaySecs: 0, rpIdHash: pinnedRpIdHash, requireVerification: false });
  const squatGuess = (await chain.read(factory.contractId, "predict_address", [scv.bytes(payerKey.credentialId), scv.bytes(payerKey.publicKey), strangersRules])).value;
  if (squatGuess === payerAccount) throw new Error("a different guardian predicted the same address");
  log(`accounts pinned to sha256(${DEMO_RP_ID}) = ${bytesToHex(pinnedRpIdHash)}; salt binds the key and every rule of the account`);

  // Zero-fee simulation: the deployed account verifies a real assertion.
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const previewSig = await signWithSoftwarePasskey(payerKey, challenge);
  const preview = await chain.read(payerAccount, "verify_assertion_preview", [
    scv.bytes(challenge),
    buildWebAuthnSigScVal(previewSig),
  ]);
  if (preview.value !== true) throw new Error("verify_assertion_preview did not return true");
  log(`verify_assertion_preview simulated: true, cpu ${preview.cpuInstructions}`);

  // Settlement funds for the demo payer smart account (it still pays 0 fees).
  setup(
    "Fund demo payer passkey account with 1,000 Testnet XLM (settlement funds, not fees)",
    await chain.transfer(TESTNET.nativeSac, deployer, payerAccount, toE7("1000")),
  );

  const payerSigner = { kind: "passkey", sign: (payload) => signWithSoftwarePasskey(payerKey, payload) };
  const milestones = scv.vec([
    scv.struct({ label: scv.string("Delivery"), bps: scv.u32(5000) }),
    scv.struct({ label: scv.string("Sign-off"), bps: scv.u32(5000) }),
  ]);
  const splits = scv.vec([
    scv.struct({ recipient: scv.address(contractorAccount), bps: scv.u32(8000) }),
    scv.struct({ recipient: scv.address(taxVault.publicKey()), bps: scv.u32(1500) }),
    scv.struct({ recipient: scv.address(studioOps.publicKey()), bps: scv.u32(500) }),
  ]);
  const expiry = Math.floor(Date.now() / 1000) + 30 * 86_400;
  // The demo studio's invoices name this deployment's own arbiter; without a decision in 14 days a dispute is split in half.
  const disputeTerms = scv.struct({ arbiter: scv.option(scv.address(arbiter.publicKey())), decision_secs: scv.u64(14 * 86_400), undecided_bps: scv.u32(5000) });
  const createInvoice = (reference, payer) =>
    chain.invoke({
      source: deployer,
      contractId: escrow.contractId,
      method: "create_invoice",
      args: [
        scv.address(deployerPublic),
        scv.option(payer ? scv.address(payer) : null),
        scv.string(reference),
        scv.symbol("EUR"),
        scv.i128(amountE7),
        scv.address(TESTNET.nativeSac),
        scv.symbol("XLM"),
        scv.vec([]),
        scv.u32(SLIPPAGE_BPS),
        scv.u64(expiry),
        milestones,
        splits,
        disputeTerms,
        scv.struct({ early_until: scv.u64(0), early_bps: scv.u32(0), due_ts: scv.u64(0), late_bps: scv.u32(0) }),
        scv.option(null),
      ],
    });
  const liveQuote = async (id) =>
    BigInt((await chain.read(escrow.contractId, "quote_invoice", [scv.u64(id), scv.symbol("XLM")])).value.pay_amount_stroops);
  const depositWithPasskey = async (id) => {
    const amount = await liveQuote(id);
    const w = deriveInvoiceAddress(escrow.contractId, id);
    const r = await chain.invoke({
      source: relayer,
      feeBump: deployer,
      contractId: escrow.contractId,
      method: "deposit_for_invoice",
      args: [scv.address(payerAccount), scv.address(w), scv.i128(amount), scv.symbol("XLM")],
      signers: { [payerAccount]: payerSigner },
    });
    return { r, amount, w };
  };

  /* -------- Tx 4: create invoice #1001 -------- */
  const c1 = await createInvoice("Q4 Design Retainer", null);
  const id1 = Number(c1.returnValue);
  const w1 = deriveInvoiceAddress(escrow.contractId, id1);
  record(4, `paidmark-escrow.create_invoice #${id1}: 25 EUR, milestones 50/50, split 80/15/5`, c1, {
    contract: "paidmark-escrow",
    invoiceId: id1,
    muxedAddress: w1,
  });

  /* -------- Tx 5: passkey deposit to W... -------- */
  const d1 = await depositWithPasskey(id1);
  record(5, `paidmark-escrow.deposit_for_invoice #${id1}: XLM paid to CAP-84 address ${w1} with no memo, passkey-signed, fee-bumped`, d1.r, {
    contract: "paidmark-escrow",
    invoiceId: id1,
    muxedAddress: w1,
    amountStroops: d1.amount.toString(),
  });

  /* -------- Tx 6 / 7: passkey releases -------- */
  const release = (id, idx) =>
    chain.invoke({
      source: relayer,
      feeBump: deployer,
      contractId: escrow.contractId,
      method: "release_milestone",
      args: [scv.u64(id), scv.u32(idx), scv.option(null)],
      signers: { [payerAccount]: payerSigner },
    });
  const payerXlmBefore = await chain.tokenBalance(TESTNET.nativeSac, payerAccount);
  const r0 = await release(id1, 0);
  const payerXlmAfter = await chain.tokenBalance(TESTNET.nativeSac, payerAccount);
  record(6, `paidmark-escrow.release_milestone #${id1} milestone 0: WebAuthn secp256r1 __check_auth by passkey account, gasless FeeBumpTransaction`, r0, {
    contract: "paidmark-escrow",
    invoiceId: id1,
    passkeyAccount: payerAccount,
    passkeyXlmSpentStroops: (payerXlmBefore - payerXlmAfter).toString(),
    receipt: r0.returnValue,
  });
  const r1 = await release(id1, 1);
  const inv1 = (await chain.read(escrow.contractId, "get_invoice", [scv.u64(id1)])).value;
  const paid = r1.returnValue.payouts.reduce((a, p) => a + BigInt(p.amount), 0n) +
    r0.returnValue.payouts.reduce((a, p) => a + BigInt(p.amount), 0n);
  if (paid !== BigInt(inv1.funded_amount)) throw new Error("split payouts do not sum to the funded amount");
  record(7, `paidmark-escrow.release_milestone #${id1} milestone 1: invoice Completed, 3-way split with 0 stroop dust`, r1, {
    contract: "paidmark-escrow",
    invoiceId: id1,
    status: inv1.status,
    fundedStroops: inv1.funded_amount,
    paidOutStroops: paid.toString(),
    receipt: r1.returnValue,
  });

  /* -------- Tx 8: direct SAC transfer to W... + reconcile -------- */
  const c2 = await createInvoice("Brand Sprint (external wallet)", externalPayer.publicKey());
  const id2 = Number(c2.returnValue);
  const w2 = deriveInvoiceAddress(escrow.contractId, id2);
  setup(`paidmark-escrow.create_invoice #${id2} bound to external payer`, c2, { invoiceId: id2 });
  const amount2 = await liveQuote(id2);
  const direct = await chain.transfer(TESTNET.nativeSac, externalPayer, w2, amount2);
  record(8, `Plain SAC token.transfer from an external wallet straight to ${w2} (invoice #${id2}), no memo`, direct, {
    contract: "native XLM SAC",
    invoiceId: id2,
    muxedAddress: w2,
    amountStroops: amount2.toString(),
  });
  // The arbiter key (not the fee sponsor) signs, passing Proof #8's
  // transaction hash as tx_ref; the contract stores it so the same transfer
  // can never fund a second invoice.
  const rec = await chain.invoke({
    source: relayer,
    contractId: escrow.contractId,
    method: "reconcile_direct_muxed_deposit",
    args: [scv.u64(id2), scv.address(externalPayer.publicKey()), scv.symbol("XLM"), scv.bytes(hexToBytes(direct.hash))],
    signers: { [arbiter.publicKey()]: arbiter },
  });
  const reconciledInto = (await chain.read(escrow.contractId, "get_reconciled_tx", [scv.bytes(hexToBytes(direct.hash))])).value;
  if (Number(reconciledInto) !== id2) throw new Error(`get_reconciled_tx(${direct.hash}) is ${reconciledInto}, expected ${id2}`);
  record(9, `paidmark-escrow.reconcile_direct_muxed_deposit #${id2}: arbiter-signed memo-less reconciliation, tx_ref = Proof #8 tx hash (single use)`, rec, {
    contract: "paidmark-escrow",
    invoiceId: id2,
    fundingMethod: rec.returnValue.funding_method,
    arbiter: arbiter.publicKey(),
    txRef: direct.hash,
  });

  /* -------- Tx 10: active funded invoice for visitors -------- */
  const c3 = await createInvoice("Website Rebuild Phase 2", null);
  const id3 = Number(c3.returnValue);
  setup(`paidmark-escrow.create_invoice #${id3}`, c3, { invoiceId: id3 });
  const d3 = await depositWithPasskey(id3);
  record(10, `paidmark-escrow.deposit_for_invoice #${id3}: funded and left open for live release testing`, d3.r, {
    contract: "paidmark-escrow",
    invoiceId: id3,
    muxedAddress: d3.w,
    amountStroops: d3.amount.toString(),
  });

  /* -------- Tx 11: RP-ID pinned passkey verification -------- */
  const rpChallenge = crypto.getRandomValues(new Uint8Array(32));
  const rpSig = await signWithSoftwarePasskey(payerKey, rpChallenge);
  const phishingSig = await signWithSoftwarePasskey({ ...payerKey, rpId: PHISHING_RP_ID }, rpChallenge);
  let wrongOriginRejection = "accepted";
  try {
    await chain.read(payerAccount, "verify_assertion_preview", [scv.bytes(rpChallenge), buildWebAuthnSigScVal(phishingSig)]);
  } catch (e) {
    wrongOriginRejection = e?.errorName ?? String(e?.message ?? e);
  }
  if (wrongOriginRejection !== "RpIdMismatch") throw new Error(`wrong-origin assertion was not rejected with RpIdMismatch: ${wrongOriginRejection}`);
  const rpTx = await chain.invoke({
    source: deployer,
    contractId: payerAccount,
    method: "verify_assertion_preview",
    args: [scv.bytes(rpChallenge), buildWebAuthnSigScVal(rpSig)],
  });
  if (rpTx.returnValue !== true) throw new Error("pinned verify_assertion_preview did not return true");
  record(
    11,
    `paidmark-passkey-account.verify_assertion_preview on the RP-ID-pinned demo payer: assertion for ${DEMO_RP_ID} verified on-chain; the same key signing for ${PHISHING_RP_ID} is rejected with RpIdMismatch (#26)`,
    rpTx,
    {
      contract: "paidmark-passkey-account",
      account: payerAccount,
      rpId: DEMO_RP_ID,
      rpIdHash: bytesToHex(pinnedRpIdHash),
      wrongOriginRpId: PHISHING_RP_ID,
      wrongOriginRejection,
    },
  );

  /* -------- Tx 14: CAP-71 guardian passkey recovery -------- */
  // A guardian-backed account whose guardian is the API's recovery guardian
  // key (not the fee sponsor), so the running API can recover it again
  // through POST /api/passkey/recover. Its waiting time is the shortest one the
  // page offers, one minute; the usual one is two days.
  const lostKey = await createSoftwarePasskey(DEMO_RP_ID);
  const replacementKey = await createSoftwarePasskey(DEMO_RP_ID);
  const guardedDeploy = await chain.invoke({
    source: relayer,
    feeBump: deployer,
    contractId: factory.contractId,
    method: "deploy_passkey_account",
    args: [
      scv.bytes(lostKey.credentialId),
      scv.bytes(lostKey.publicKey),
      scv.accountRules({ guardian: guardian.publicKey(), recoveryDelaySecs: RECOVERY_TRIAL_SECS, rpIdHash: pinnedRpIdHash, requireVerification: false }),
    ],
  });
  const recoveryAccount = guardedDeploy.returnValue;
  setup(`paidmark-account-factory.deploy_passkey_account: recovery demo account with CAP-71 guardian ${guardian.publicKey()}`, guardedDeploy, {
    account: recoveryAccount,
    guardian: guardian.publicKey(),
  });
  // A small balance, so the payment attempt below can only fail on auth.
  setup(
    "Fund the recovery demo account with 5 Testnet XLM",
    await chain.transfer(TESTNET.nativeSac, deployer, recoveryAccount, toE7("5")),
  );
  const guardianSigner = { kind: "delegates", delegates: [guardian] };
  // The guardian must not be able to move funds: delegated auth for a SAC
  // transfer is rejected by __check_auth in the enforcing simulation, so
  // nothing is submitted.
  let guardianPaymentRejection = "accepted";
  try {
    await chain.invoke({
      source: relayer,
      feeBump: deployer,
      contractId: TESTNET.nativeSac,
      method: "transfer",
      args: [scv.address(recoveryAccount), scv.address(guardian.publicKey()), scv.i128(1n)],
      signers: { [recoveryAccount]: guardianSigner },
    });
  } catch (e) {
    guardianPaymentRejection = String(e?.message ?? e).slice(0, 200);
  }
  if (guardianPaymentRejection === "accepted") throw new Error("the guardian was able to authorize a payment");
  if (!/auth|Unauthorized|#8\b/i.test(guardianPaymentRejection)) {
    throw new Error(`guardian payment attempt failed for another reason: ${guardianPaymentRejection}`);
  }
  const signerBefore = (await chain.read(recoveryAccount, "get_signer")).value;
  const proposal = await chain.invoke({
    source: relayer,
    feeBump: deployer,
    contractId: recoveryAccount,
    method: "propose_recovery",
    args: [scv.bytes(replacementKey.credentialId), scv.bytes(replacementKey.publicKey)],
    signers: { [recoveryAccount]: guardianSigner },
  });
  setup(`paidmark-passkey-account.propose_recovery on ${recoveryAccount}, signed by the guardian through delegate_auth (ADDRESS_WITH_DELEGATES)`, proposal, { account: recoveryAccount });
  let earlyFinish = "accepted";
  try {
    await chain.read(recoveryAccount, "finish_recovery", []);
  } catch (e) {
    earlyFinish = e?.errorName ?? String(e?.message ?? e);
  }
  if (earlyFinish !== "RecoveryNotReady") throw new Error(`finish_recovery before the waiting time was not refused with RecoveryNotReady: ${earlyFinish}`);
  const waitMs = Number(proposal.returnValue) * 1000 + 8_000 - Date.now();
  log(`the proposed key waits ${Math.ceil(waitMs / 1000)} s, in which the old one could stop it`);
  await new Promise((r) => setTimeout(r, Math.max(0, waitMs)));
  const rotation = await chain.invoke({ source: relayer, feeBump: deployer, contractId: recoveryAccount, method: "finish_recovery", args: [] });
  const signerAfter = (await chain.read(recoveryAccount, "get_signer")).value;
  if (signerAfter.public_key !== bytesToHex(replacementKey.publicKey) || Number(signerAfter.rotation_count) !== 1) {
    throw new Error("finish_recovery did not install the replacement passkey");
  }
  if (signerAfter.guardian !== guardian.publicKey() || signerAfter.rp_id_hash !== bytesToHex(pinnedRpIdHash)) {
    throw new Error("rotation changed the guardian or the RP ID pin");
  }
  // The replacement key now verifies on the same C... address.
  const recChallenge = crypto.getRandomValues(new Uint8Array(32));
  const recPreview = await chain.read(recoveryAccount, "verify_assertion_preview", [
    scv.bytes(recChallenge),
    buildWebAuthnSigScVal(await signWithSoftwarePasskey(replacementKey, recChallenge)),
  ]);
  if (recPreview.value !== true) throw new Error("replacement passkey does not verify after rotation");
  record(
    14,
    `paidmark-passkey-account.finish_recovery on ${recoveryAccount}: the guardian proposed another key through delegate_auth (CAP-71, ADDRESS_WITH_DELEGATES), and after the account's waiting time of ${RECOVERY_TRIAL_SECS} seconds it took over on the same C... address; finishing earlier was refused with ${earlyFinish}, and so was a payment signed by the guardian`,
    rotation,
    {
      contract: "paidmark-passkey-account",
      account: recoveryAccount,
      guardian: guardian.publicKey(),
      credentialType: "addressWithDelegates",
      oldCredentialIdHex: signerBefore.credential_id,
      newCredentialIdHex: signerAfter.credential_id,
      newPublicKeyHex: signerAfter.public_key,
      rotationCount: Number(signerAfter.rotation_count),
      replacementVerifyCpuInstructions: recPreview.cpuInstructions,
      guardianPaymentRejection,
      earlyFinishRejection: earlyFinish,
      relatedTxs: [
        { label: "deploy_passkey_account with a guardian", txHash: guardedDeploy.hash },
        { label: "propose_recovery, signed by the guardian", txHash: proposal.hash },
      ],
    },
  );

  /* -------- Tx 17: refund_unallocated_deposit -------- */
  // The payer sends half the quote straight to W...: below the
  // slippage floor, so it can never be reconciled. The arbiter refunds the
  // exact stroops to the verified sender, with that transfer's hash as the
  // single-use tx_ref; the funded invoices above are untouched.
  const c4 = await createInvoice("Underpaid direct transfer (refund proof)", externalPayer.publicKey());
  const id4 = Number(c4.returnValue);
  const w4 = deriveInvoiceAddress(escrow.contractId, id4);
  setup(`paidmark-escrow.create_invoice #${id4} bound to the external payer`, c4, { invoiceId: id4 });
  const quote4 = await liveQuote(id4);
  const partial = quote4 / 2n;
  const trackedBefore = BigInt((await chain.read(escrow.contractId, "tracked_balance", [scv.address(TESTNET.nativeSac)])).value);
  const under = await chain.transfer(TESTNET.nativeSac, externalPayer, w4, partial);
  setup(`Plain SAC transfer of half the quote (${fromE7(partial, 7)} XLM) from the external wallet to ${w4}`, under, { invoiceId: id4, amountStroops: partial.toString() });
  let reconcileRejection = "accepted";
  try {
    await chain.read(escrow.contractId, "reconcile_direct_muxed_deposit", [scv.u64(id4), scv.address(externalPayer.publicKey()), scv.symbol("XLM"), scv.bytes(hexToBytes(under.hash))]);
  } catch (e) {
    reconcileRejection = e?.errorName ?? String(e?.message ?? e);
  }
  if (reconcileRejection !== "AmountTooLow") throw new Error(`the underpaid transfer was not rejected with AmountTooLow: ${reconcileRejection}`);
  const extBefore = await chain.tokenBalance(TESTNET.nativeSac, externalPayer.publicKey());
  const refund = await chain.invoke({
    source: relayer,
    feeBump: sponsor,
    contractId: escrow.contractId,
    method: "refund_unallocated_deposit",
    args: [scv.address(TESTNET.nativeSac), scv.address(externalPayer.publicKey()), scv.i128(partial), scv.bytes(hexToBytes(under.hash))],
    signers: { [arbiter.publicKey()]: arbiter },
  });
  const extAfter = await chain.tokenBalance(TESTNET.nativeSac, externalPayer.publicKey());
  if (extAfter - extBefore !== partial) throw new Error(`the external payer received ${extAfter - extBefore}, expected ${partial}`);
  const trackedAfter = BigInt((await chain.read(escrow.contractId, "tracked_balance", [scv.address(TESTNET.nativeSac)])).value);
  if (trackedAfter !== trackedBefore) throw new Error("refund_unallocated_deposit changed the tracked (funded) balance");
  let replayRejection = "accepted";
  try {
    await chain.read(escrow.contractId, "refund_unallocated_deposit", [scv.address(TESTNET.nativeSac), scv.address(externalPayer.publicKey()), scv.i128(1n), scv.bytes(hexToBytes(under.hash))]);
  } catch (e) {
    replayRejection = e?.errorName ?? String(e?.message ?? e);
  }
  if (replayRejection !== "TxAlreadyReconciled") throw new Error(`replay was not rejected with TxAlreadyReconciled: ${replayRejection}`);
  record(
    17,
    `paidmark-escrow.refund_unallocated_deposit: an underpaid direct transfer to ${w4} (invoice #${id4}, half the quote, AmountTooLow on reconcile) returned 100% to its sender by the arbiter; tx_ref = that transfer's hash, replay rejected with TxAlreadyReconciled (#28), tracked escrow unchanged`,
    refund,
    {
      contract: "paidmark-escrow",
      invoiceId: id4,
      muxedAddress: w4,
      arbiter: arbiter.publicKey(),
      transferTx: under.hash,
      refundedStroops: partial.toString(),
      trackedBeforeStroops: trackedBefore.toString(),
      trackedAfterStroops: trackedAfter.toString(),
      reconcileRejection,
      replayRejection,
    },
  );

  /* -------- Tx 18: requote_invoice -------- */
  const c5 = await createInvoice("Long-lived retainer (requote proof)", null);
  const id5 = Number(c5.returnValue);
  setup(`paidmark-escrow.create_invoice #${id5}`, c5, { invoiceId: id5 });
  const before5 = (await chain.read(escrow.contractId, "get_invoice", [scv.u64(id5)])).value;
  const requote = await chain.invoke({
    source: deployer,
    contractId: escrow.contractId,
    method: "requote_invoice",
    args: [scv.u64(id5)],
  });
  const after5 = (await chain.read(escrow.contractId, "get_invoice", [scv.u64(id5)])).value;
  if (after5.quoted_pay_amount_stroops !== requote.returnValue.pay_amount_stroops) throw new Error("requote_invoice did not store the live quote");
  record(
    18,
    `paidmark-escrow.requote_invoice #${id5}: the creator refreshed a Draft quote from the live fx-guard (${fromE7(before5.quoted_pay_amount_stroops, 7)} -> ${fromE7(after5.quoted_pay_amount_stroops, 7)} XLM), so a long-lived invoice stays payable after XLM moves beyond its slippage guard`,
    requote,
    {
      contract: "paidmark-escrow",
      invoiceId: id5,
      previousPayAmountStroops: before5.quoted_pay_amount_stroops,
      quotedPayAmountStroops: after5.quoted_pay_amount_stroops,
      quotedFxRateE7: after5.quoted_fx_rate_e7,
    },
  );

  /* -------- Tx 19 / 20: deposit box -------- */
  // A plain transfer to the payer's own deposit address. The relayer, which
  // has no role in the escrow, locks it: no arbiter and no payer signature.
  const c6 = await createInvoice("Any-wallet payment (deposit box proof)", null);
  const id6 = Number(c6.returnValue);
  setup(`paidmark-escrow.create_invoice #${id6}`, c6, { invoiceId: id6 });
  const boxArgs = [scv.u64(id6), scv.address(externalPayer.publicKey())];
  const box = (await chain.read(escrow.contractId, "deposit_box", boxArgs)).value;
  const boxLocal = await deriveDepositBoxAddress({
    escrowContractId: escrow.contractId,
    invoiceId: id6,
    payer: externalPayer.publicKey(),
    networkPassphrase: TESTNET.networkPassphrase,
  });
  if (box !== boxLocal) throw new Error(`deposit_box is ${box}, the SDK derived ${boxLocal}`);
  const amount6 = await liveQuote(id6);
  // The payer sends 3 XLM too much; the contract keeps the price and sends the rest back in the same transaction.
  const extra = toE7("3");
  const boxTransfer = await chain.transfer(TESTNET.nativeSac, externalPayer, box, amount6 + extra);
  setup(`Plain SAC transfer of ${fromE7(amount6 + extra, 7)} XLM, 3 more than the price, from the external wallet to its deposit box ${box} (invoice #${id6}), no memo`, boxTransfer, { invoiceId: id6, amountStroops: (amount6 + extra).toString() });
  const beforeFund = await chain.tokenBalance(TESTNET.nativeSac, externalPayer.publicKey());
  const boxFund = await chain.invoke({ source: relayer, feeBump: sponsor, contractId: escrow.contractId, method: "fund_from_box", args: [...boxArgs, scv.symbol("XLM")] });
  if (boxFund.returnValue.status !== "Funded" || boxFund.returnValue.payer !== externalPayer.publicKey()) throw new Error("fund_from_box did not bind and fund the invoice");
  const cameBack = (await chain.tokenBalance(TESTNET.nativeSac, externalPayer.publicKey())) - beforeFund;
  if (cameBack + BigInt(boxFund.returnValue.funded_amount) !== amount6 + extra || cameBack <= 0n) throw new Error(`fund_from_box returned ${cameBack} of ${amount6 + extra} stroops`);
  record(19, `paidmark-escrow.fund_from_box #${id6}: a plain transfer to the payer's deposit address ${box} locked into the escrow by an unrelated account, without the arbiter and without a payer signature; the ${fromE7(cameBack, 7)} XLM paid too much went back in the same transaction`, boxFund, {
    contract: "paidmark-escrow",
    invoiceId: id6,
    depositBox: box,
    payer: externalPayer.publicKey(),
    submittedBy: relayer.publicKey(),
    transferTx: boxTransfer.hash,
    returnedStroops: cameBack.toString(),
    fundedStroops: boxFund.returnValue.funded_amount,
    fundingMethod: boxFund.returnValue.funding_method,
  });
  const late = toE7("3");
  const lateTransfer = await chain.transfer(TESTNET.nativeSac, externalPayer, box, late);
  setup(`Late SAC transfer of 3 XLM to the deposit box of the already funded invoice #${id6}`, lateTransfer, { invoiceId: id6, amountStroops: late.toString() });
  const payerBefore = await chain.tokenBalance(TESTNET.nativeSac, externalPayer.publicKey());
  const boxRefund = await chain.invoke({ source: relayer, feeBump: sponsor, contractId: escrow.contractId, method: "refund_box", args: [...boxArgs, scv.address(TESTNET.nativeSac)] });
  const payerGot = (await chain.tokenBalance(TESTNET.nativeSac, externalPayer.publicKey())) - payerBefore;
  if (payerGot !== late || String(boxRefund.returnValue) !== late.toString()) throw new Error(`refund_box returned ${payerGot}, expected ${late}`);
  record(20, `paidmark-escrow.refund_box #${id6}: a second transfer that arrived after funding returned in full to the payer, submitted by an unrelated account that cannot choose the destination`, boxRefund, {
    contract: "paidmark-escrow",
    invoiceId: id6,
    depositBox: box,
    payer: externalPayer.publicKey(),
    submittedBy: relayer.publicKey(),
    transferTx: lateTransfer.hash,
    refundedStroops: late.toString(),
  });

  /* -------- Tx 21: delivery, dispute, refund -------- */
  // The contractor signs for the file it delivers, the client objects within
  // the review window, and the arbiter agrees: the refund leaves in the same
  // transaction, without waiting for the invoice to expire.
  const c7 = await createInvoice("Disputed delivery (refund proof)", null);
  const id7 = Number(c7.returnValue);
  setup(`paidmark-escrow.create_invoice #${id7}`, c7, { invoiceId: id7 });
  const d7 = await depositWithPasskey(id7);
  setup(`paidmark-escrow.deposit_for_invoice #${id7}`, d7.r, { invoiceId: id7, amountStroops: d7.amount.toString() });
  const fileHash = createHash("sha256").update("Paidmark demo delivery").digest("hex");
  const step7 = (method, args, signers) => chain.invoke({ source: relayer, feeBump: sponsor, contractId: escrow.contractId, method, args, signers });
  const contractorSigner = { kind: "passkey", sign: (payload) => signWithSoftwarePasskey(contractorKey, payload) };
  const delivered7 = await step7("mark_milestone_delivered", [scv.u64(id7), scv.u32(0), scv.bytes(hexToBytes(fileHash)), scv.option(null)], { [contractorAccount]: contractorSigner });
  const review7 = (await chain.read(escrow.contractId, "get_milestone_review", [scv.u64(id7)])).value[0];
  if (review7.file_hash !== fileHash) throw new Error(`the review names file ${review7.file_hash}, expected ${fileHash}`);
  const disputed7 = await step7("dispute_milestone", [scv.u64(id7), scv.u32(0)], { [payerAccount]: payerSigner });
  const payer7 = await chain.tokenBalance(TESTNET.nativeSac, payerAccount);
  const resolved7 = await step7("resolve_dispute", [scv.u64(id7), scv.u32(0), scv.bool(false)], { [arbiter.publicKey()]: arbiter });
  const back7 = (await chain.tokenBalance(TESTNET.nativeSac, payerAccount)) - payer7;
  const inv7 = (await chain.read(escrow.contractId, "get_invoice", [scv.u64(id7)])).value;
  if (back7 !== d7.amount || inv7.status !== "Refunded") throw new Error(`the client got ${back7} of ${d7.amount} back, invoice is ${inv7.status}`);
  record(21, `paidmark-escrow.resolve_dispute #${id7}: the contractor delivered a file by its SHA-256, the client disputed it with its passkey, and the arbiter's decision returned all ${fromE7(back7, 7)} XLM to the client in one transaction`, resolved7, {
    contract: "paidmark-escrow",
    invoiceId: id7,
    arbiter: arbiter.publicKey(),
    fileHash,
    refundedStroops: back7.toString(),
    relatedTxs: [
      { label: "deposit_for_invoice", txHash: d7.r.hash },
      { label: "mark_milestone_delivered", txHash: delivered7.hash },
      { label: "dispute_milestone", txHash: disputed7.hash },
    ],
  });

  /* -------- live CCTP reachability (read-only) -------- */
  const cctpLive = {};
  for (const [k, id, m] of [
    ["localDomain", CCTP.messageTransmitter, "get_local_domain"],
    ["messengerPaused", CCTP.tokenMessengerMinter, "paused"],
    ["forwarderTokenMessengerMinter", CCTP.cctpForwarder, "get_token_messenger_minter"],
    ["forwarderMessageTransmitter", CCTP.cctpForwarder, "get_message_transmitter"],
  ]) {
    cctpLive[k] = (await chain.read(id, m)).value;
  }
  const cctpReachable =
    Number(cctpLive.localDomain) === CCTP.domain && cctpLive.forwarderTokenMessengerMinter === CCTP.tokenMessengerMinter && cctpLive.forwarderMessageTransmitter === CCTP.messageTransmitter;
  log(`CCTP domain ${cctpLive.localDomain}, forwarder wired: ${cctpReachable}`);

  const stats = (await chain.read(escrow.contractId, "get_stats")).value;
  const health = (await chain.read(fx.contractId, "health")).value;
  const finalLedger = await chain.latestLedger();

  const out = {
    project: "paidmark",
    network: "testnet",
    protocolVersion: finalLedger.protocolVersion,
    networkPassphrase: TESTNET.networkPassphrase,
    rpcUrl: TESTNET.rpcUrl,
    horizonUrl: TESTNET.horizonUrl,
    deployedAt: new Date().toISOString(),
    deployedAtLedger: latest.sequence,
    deployer: deployerPublic,
    contracts: {
      fxGuard: { contractId: fx.contractId, wasmHash: fxWasm.wasmHash, wasmBytes: fxWasm.sizeBytes, uploadTx: fxWasm.uploadTx, deployTx: fx.deployTx, explorerUrl: explorerContract(fx.contractId) },
      passkeyAccount: { wasmHash: accountWasm.wasmHash, wasmBytes: accountWasm.sizeBytes, uploadTx: accountWasm.uploadTx, note: "Deployed per user by paidmark-account-factory" },
      accountFactory: { contractId: factory.contractId, wasmHash: factoryWasm.wasmHash, wasmBytes: factoryWasm.sizeBytes, uploadTx: factoryWasm.uploadTx, deployTx: factory.deployTx, explorerUrl: explorerContract(factory.contractId) },
      escrow: { contractId: escrow.contractId, wasmHash: escrowWasm.wasmHash, wasmBytes: escrowWasm.sizeBytes, uploadTx: escrowWasm.uploadTx, deployTx: escrow.deployTx, explorerUrl: explorerContract(escrow.contractId) },
      depositBox: { wasmHash: boxWasm.wasmHash, wasmBytes: boxWasm.sizeBytes, uploadTx: boxWasm.uploadTx, note: "Deployed per invoice and payer by paidmark-escrow" },
    },
    references: {
      reflectorOracle: TESTNET.reflectorOracle,
      reflectorOracleMainnet: TESTNET.reflectorOracleMainnet,
      reflectorFiatOracle: REFLECTOR_FIAT_ORACLE,
      redstoneAdapter: REDSTONE_ADAPTER,
      chainlinkProxy: CHAINLINK_PROXY,
      nativeXlmSac: TESTNET.nativeSac,
      usdcSac: TESTNET.usdcSac,
      eurcSac: TESTNET.eurcSac,
      cctp: CCTP,
      testAnchor: TEST_ANCHOR,
    },
    config: {
      maxStalenessSecs: STALENESS_SECS,
      fiatMaxStalenessSecs: FIAT_STALENESS_SECS,
      secondaryMaxStalenessSecs: SECONDARY_STALENESS_SECS,
      eurSecondaryMaxStalenessSecs: EUR_SECONDARY_STALENESS_SECS,
      maxDeviationBps: MAX_DEVIATION_BPS,
      depegToleranceBps: DEPEG_BPS,
      defaultSlippageBps: SLIPPAGE_BPS,
    },
    accounts: {
      deployerAndFeeSponsor: deployerPublic,
      relayer: relayer.publicKey(),
      apiSponsor: sponsor.publicKey(),
      escrowArbiter: arbiter.publicKey(),
      recoveryGuardian: guardian.publicKey(),
      demoPayerPasskeyAccount: payerAccount,
      contractorPasskeyAccount: contractorAccount,
      taxVault: taxVault.publicKey(),
      studioOps: studioOps.publicKey(),
      externalPayer: externalPayer.publicKey(),
      recoveryDemoPasskeyAccount: recoveryAccount,
    },
    invoices: [
      { invoiceId: id1, reference: "Q4 Design Retainer", muxedAddress: w1, expectedStatus: "Completed" },
      { invoiceId: id2, reference: "Brand Sprint (external wallet)", muxedAddress: w2, expectedStatus: "Funded" },
      { invoiceId: id3, reference: "Website Rebuild Phase 2", muxedAddress: d3.w, expectedStatus: "Funded" },
      { invoiceId: id4, reference: "Underpaid direct transfer (refund proof)", muxedAddress: w4, expectedStatus: "Draft" },
      { invoiceId: id5, reference: "Long-lived retainer (requote proof)", muxedAddress: deriveInvoiceAddress(escrow.contractId, id5), expectedStatus: "Draft" },
      { invoiceId: id6, reference: "Any-wallet payment (deposit box proof)", muxedAddress: deriveInvoiceAddress(escrow.contractId, id6), expectedStatus: "Funded" },
      { invoiceId: id7, reference: "Disputed delivery (refund proof)", muxedAddress: deriveInvoiceAddress(escrow.contractId, id7), expectedStatus: "Refunded" },
    ],
    roleSeparation: {
      roleSeparation: true,
      feeSponsor: sponsor.publicKey(),
      escrowArbiter: arbiter.publicKey(),
      recoveryGuardian: guardian.publicKey(),
      relayerChannel: relayer.publicKey(),
      note: "Three distinct keys: the fee sponsor only pays FeeBumpTransaction fees (and Testnet demo top-ups), the arbiter only signs reconcile_direct_muxed_deposit, refund_unallocated_deposit and resolve_dispute, the guardian only signs propose_recovery.",
    },
    unallocatedRefund: {
      invoiceId: id4,
      payer: externalPayer.publicKey(),
      transferTx: under.hash,
      sentStroops: partial.toString(),
      liveQuoteStroops: quote4.toString(),
      reconcileRejection,
      refundTx: refund.hash,
      refundedStroops: partial.toString(),
      replayRejection,
      proofStep: 17,
    },
    requote: {
      invoiceId: id5,
      previousPayAmountStroops: before5.quoted_pay_amount_stroops,
      quotedPayAmountStroops: after5.quoted_pay_amount_stroops,
      quotedFxRateE7: after5.quoted_fx_rate_e7,
      txHash: requote.hash,
      proofStep: 18,
    },
    cctp: { ...CCTP, live: cctpLive, reachable: cctpReachable, checkedAt: new Date().toISOString() },
    passkeyPreview: { account: payerAccount, verified: true, cpuInstructions: preview.cpuInstructions },
    rpIdPinning: {
      rpId: DEMO_RP_ID,
      rpIdHash: bytesToHex(pinnedRpIdHash),
      pinnedAccounts: [payerAccount, contractorAccount],
      proofStep: 11,
      proofTx: rpTx.hash,
      wrongOriginRpId: PHISHING_RP_ID,
      wrongOriginRejection,
      accountSalt: "sha256(len(credential_id) || credential_id || public_key || rp_id_hash option || guardian option || recovery_delay_secs || require_verification)",
    },
    guardianRecovery: {
      account: recoveryAccount,
      guardian: guardian.publicKey(),
      guardianRole: "API recovery guardian (PAIDMARK_GUARDIAN_SECRET), a key separate from the fee sponsor and the arbiter",
      scope: "propose_recovery only",
      waitSecs: RECOVERY_TRIAL_SECS,
      proofStep: 14,
      proofTx: rotation.hash,
      oldCredentialIdHex: signerBefore.credential_id,
      newCredentialIdHex: signerAfter.credential_id,
      rotationCount: Number(signerAfter.rotation_count),
      guardianPaymentRejection,
    },
    stats,
    fxHealthAtDeploy: health,
    proofs,
    setupTransactions: setupTxs,
  };
  mkdirSync(join(ROOT, "deployments"), { recursive: true });
  writeFileSync(join(ROOT, "deployments", "testnet.json"), JSON.stringify(out, null, 2) + "\n");
  log("wrote deployments/testnet.json");

  const exported = await exportSoftwarePasskey(payerKey);
  const managed = new Map([
    ["PAIDMARK_SPONSOR_SECRET", sponsor.secret()],
    ["PAIDMARK_CHANNEL_SECRET", relayer.secret()],
    ["PAIDMARK_ARBITER_SECRET", arbiter.secret()],
    ["PAIDMARK_GUARDIAN_SECRET", guardian.secret()],
    ["PAIDMARK_DEMO_PAYER_ACCOUNT", payerAccount],
    ["PAIDMARK_DEMO_PAYER_PASSKEY", Buffer.from(JSON.stringify(exported)).toString("base64")],
    ["PAIDMARK_EXTERNAL_PAYER_SECRET", externalPayer.secret()],
  ]);
  const lines = ["# Generated by scripts/deploy-testnet.mjs. Testnet only. Never commit this file."];
  for (const [k, v] of managed) lines.push(`${k}=${v}`);
  // Keep any other local settings (PORT, Telegram, webhook secret, ...).
  for (const [k, v] of envFile) if (!managed.has(k)) lines.push(`${k}=${v}`);
  if (!envFile.has("PORT")) lines.push("PORT=8788");
  writeFileSync(join(ROOT, ".env"), lines.join("\n") + "\n");
  log("wrote .env (gitignored): fee sponsor, relayer, arbiter and guardian keys plus the demo payer passkey");
}

main().catch((e) => {
  console.error("[deploy] FAILED:", e?.stack ?? e);
  process.exit(1);
});
