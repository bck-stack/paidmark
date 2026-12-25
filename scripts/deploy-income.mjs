#!/usr/bin/env node
/**
 * Deploys paidmark-income next to the escrow of deployments/testnet.json and
 * writes it into that file. Needs the Wasm that CI built (artifact `wasm`), as
 * a build on another system has another hash.
 *
 *   node scripts/deploy-income.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, readDeployment, writeDeployment } from "./live-api.mjs";
import { Horizon, Keypair, Operation, TESTNET, TransactionBuilder, explorerContract, friendbotFund } from "../packages/sdk/dist/index.js";

const IDENTITY = process.env.PAIDMARK_DEPLOYER_IDENTITY ?? "paidmark-dev";
const STELLAR = process.platform === "win32" ? "stellar.exe" : "stellar";
/** Upper bound of the Testnet upload fee per Wasm byte seen in December 2026 (about 0.19 XLM). */
const UPLOAD_XLM_PER_BYTE = 0.25;
const horizon = new Horizon.Server(TESTNET.horizonUrl);
const log = (...a) => console.log("[deploy-income]", ...a);

function stellar(...args) {
  const r = spawnSync(STELLAR, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`stellar ${args.slice(0, 2).join(" ")} failed:\n${r.stderr}`);
  return { last: r.stdout.trim().split(/\r?\n/).pop() ?? "", hashes: [...`${r.stderr}\n${r.stdout}`.matchAll(/\b([0-9a-f]{64})\b/g)].map((m) => m[1]) };
}

async function fund(deployer, need) {
  const balance = async () => Number((await horizon.loadAccount(deployer)).balances.find((b) => b.asset_type === "native")?.balance ?? 0);
  for (let have = await balance(); have < need; have = await balance()) {
    log(`the deployer holds ${have.toFixed(0)} XLM and needs ${need.toFixed(0)}`);
    const temp = Keypair.random();
    await friendbotFund(temp.publicKey());
    const tx = new TransactionBuilder(await horizon.loadAccount(temp.publicKey()), { fee: "1000", networkPassphrase: TESTNET.networkPassphrase })
      .addOperation(Operation.accountMerge({ destination: deployer }))
      .setTimeout(60)
      .build();
    tx.sign(temp);
    await horizon.submitTransaction(tx);
  }
}

const file = join(ROOT, "target", "wasm32v1-none", "release", "paidmark_income.wasm");
if (!existsSync(file)) throw new Error(`missing ${file}: download the wasm artifact of CI first`);
const wasmBytes = readFileSync(file).length;
const deployment = readDeployment();
const deployer = stellar("keys", "address", IDENTITY).last;
await fund(deployer, wasmBytes * UPLOAD_XLM_PER_BYTE + 1_500);

const net = ["--source", IDENTITY, "--network", "testnet"];
const up = stellar("contract", "upload", "--wasm", file, ...net);
const wasmHash = up.last;
log(`uploaded ${wasmBytes} bytes, hash ${wasmHash}`);
const made = stellar("contract", "deploy", "--wasm-hash", wasmHash, ...net, "--", "--escrow", deployment.contracts.escrow.contractId);
const contractId = made.last;
if (!/^C[A-Z2-7]{55}$/.test(contractId)) throw new Error(`unexpected answer: ${contractId}`);
deployment.contracts.income = {
  contractId,
  wasmHash,
  wasmBytes,
  uploadTx: up.hashes.find((h) => h !== wasmHash) ?? null,
  deployTx: made.hashes.find((h) => h !== wasmHash) ?? null,
  explorerUrl: explorerContract(contractId),
};
writeDeployment(deployment);
log(`paidmark-income ${contractId}`);
