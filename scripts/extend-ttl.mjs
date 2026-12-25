#!/usr/bin/env node
/**
 * Extends the TTL of every ledger entry the Paidmark Testnet demo depends on:
 * - Wasm code of all 6 contracts (income, fx-guard, passkey-account, account-factory,
 *   escrow, deposit-box),
 * - contract instances of fx-guard, account-factory, escrow and the demo
 *   passkey accounts,
 * - persistent data: escrow invoices, receipts and tracked balances, factory
 *   account lookups of the demo passkeys, delivered file hashes.
 *
 * Contracts only bump their own entries by about 8 days when they are used
 * (see paidmark_types::ttl), so this script keeps the deployment alive between
 * uses. It reads deployments/testnet.json, signs with the Stellar CLI identity
 * PAIDMARK_DEPLOYER_IDENTITY (default paidmark-dev, secret read in memory from
 * `stellar keys show`), tops the deployer up through Friendbot merges when the
 * rent is more than its balance (Testnet only), and records each entry's new
 * liveUntilLedger in deployments/testnet.json under "ttl".
 *
 * Rent on Testnet is high (December 2026: about 12,000 XLM to extend the
 * 12 KB fx-guard code by 700,000 ledgers). A classic fee is a uint32 of
 * stroops (about 429 XLM), so groups that cost more are halved, and single
 * code entries above that limit go through `stellar contract extend`, which
 * wraps the transaction in a fee bump with an int64 fee.
 *
 * Usage: node scripts/extend-ttl.mjs [--ledgers 700000] [--dry-run]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Address,
  DEMO_INCOME_SECRET,
  Horizon,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TESTNET,
  TransactionBuilder,
  friendbotFund,
  incomeOwner,
  rpc,
  scv,
  xdr,
} from "../packages/sdk/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEPLOYMENTS = join(ROOT, "deployments", "testnet.json");
const IDENTITY = process.env.PAIDMARK_DEPLOYER_IDENTITY ?? "paidmark-dev";
const STELLAR = process.platform === "win32" ? "stellar.exe" : "stellar";
/** About 40 days of 5-second ledgers: from late December 2026 through January 2027. */
const DEFAULT_LEDGERS = 700_000;
const DATA_BATCH = 16;
/** Keep this much XLM on the deployer after paying rent. */
const RESERVE_XLM = 50;

const log = (...a) => console.log("[extend-ttl]", ...a);
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const dryRun = args.includes("--dry-run");
const extendTo = Number(flag("--ledgers") ?? DEFAULT_LEDGERS);
if (!Number.isInteger(extendTo) || extendTo < 17_280 || extendTo > 3_110_400) {
  throw new Error("--ledgers must be an integer between 17,280 (1 day) and 3,110,400 (Testnet max TTL)");
}

const d = JSON.parse(readFileSync(DEPLOYMENTS, "utf8"));
const server = new rpc.Server(d.rpcUrl ?? TESTNET.rpcUrl);
const horizon = new Horizon.Server(d.horizonUrl ?? TESTNET.horizonUrl);

/* ---------------- ledger keys ---------------- */

const codeKey = (hashHex) => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hashHex, "hex") }));
const dataKey = (contractId, key) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
const instanceKey = (contractId) => dataKey(contractId, xdr.ScVal.scvLedgerKeyContractInstance());
/** A `#[contracttype]` enum tuple variant such as `Invoice(1001)`. */
const variant = (name, value) => scv.vec([scv.symbol(name), value]);
const keyId = (k) => k.toXdr("base64");

function wantedEntries() {
  const c = d.contracts;
  const list = [
    { label: "paidmark-fx-guard Wasm code", kind: "code", wasmHash: c.fxGuard.wasmHash, key: codeKey(c.fxGuard.wasmHash) },
    { label: "paidmark-passkey-account Wasm code", kind: "code", wasmHash: c.passkeyAccount.wasmHash, key: codeKey(c.passkeyAccount.wasmHash) },
    { label: "paidmark-account-factory Wasm code", kind: "code", wasmHash: c.accountFactory.wasmHash, key: codeKey(c.accountFactory.wasmHash) },
    { label: "paidmark-escrow Wasm code", kind: "code", wasmHash: c.escrow.wasmHash, key: codeKey(c.escrow.wasmHash) },
    { label: "paidmark-deposit-box Wasm code", kind: "code", wasmHash: c.depositBox.wasmHash, key: codeKey(c.depositBox.wasmHash) },
    { label: "paidmark-income Wasm code", kind: "code", wasmHash: c.income.wasmHash, key: codeKey(c.income.wasmHash) },
    { label: "paidmark-fx-guard instance", kind: "instance", key: instanceKey(c.fxGuard.contractId) },
    { label: "paidmark-account-factory instance", kind: "instance", key: instanceKey(c.accountFactory.contractId) },
    { label: "paidmark-escrow instance", kind: "instance", key: instanceKey(c.escrow.contractId) },
    { label: "paidmark-income instance", kind: "instance", key: instanceKey(c.income.contractId) },
  ];
  const accounts = new Set([
    d.accounts.demoPayerPasskeyAccount,
    d.accounts.contractorPasskeyAccount,
    ...(d.rpIdPinning?.pinnedAccounts ?? []),
    ...(d.accounts.recoveryDemoPasskeyAccount ? [d.accounts.recoveryDemoPasskeyAccount] : []),
    ...(d.accounts.studioSellerPasskeyAccount ? [d.accounts.studioSellerPasskeyAccount] : []),
  ]);
  for (const a of accounts) if (a) list.push({ label: `passkey account ${a.slice(0, 6)}...${a.slice(-4)} instance`, kind: "instance", key: instanceKey(a) });
  for (const p of d.proofs) {
    if (p.credentialIdHex && p.publicKeyHex && p.rpIdHash) {
      // `account_salt` of the factory for an account without a guardian: length, id, key, RP ID hash, no guardian, no wait, no verification rule.
      const [id, publicKey, rpIdHash] = [p.credentialIdHex, p.publicKeyHex, p.rpIdHash].map((h) => Buffer.from(h, "hex"));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(id.length);
      const salt = createHash("sha256").update(Buffer.concat([length, id, publicKey, Buffer.from([1]), rpIdHash, Buffer.from([0]), Buffer.alloc(4), Buffer.from([0])])).digest();
      list.push({
        label: `factory AccountBySalt for ${String(p.account).slice(0, 6)}...`,
        kind: "data",
        key: dataKey(c.accountFactory.contractId, variant("AccountBySalt", scv.bytes(salt))),
      });
    }
  }
  const next = Number(d.stats?.next_invoice_id ?? 1004);
  const lastKnown = Math.max(next - 1, ...d.invoices.map((i) => i.invoiceId));
  for (let id = 1001; id <= lastKnown + 40; id++) {
    list.push({ label: `escrow Invoice(${id})`, kind: "data", key: dataKey(c.escrow.contractId, variant("Invoice", scv.u64(id))) });
    list.push({ label: `escrow Receipts(${id})`, kind: "data", key: dataKey(c.escrow.contractId, variant("Receipts", scv.u64(id))) });
    for (const m of [0, 1]) {
      for (const name of ["MilestoneDeliveredAt", "MilestoneFile", "FileLock", "FileKey", "Award"]) {
        list.push({ label: `escrow ${name}(${id}, ${m})`, kind: "data", key: dataKey(c.escrow.contractId, scv.vec([scv.symbol(name), scv.u64(id), scv.u32(m)])) });
      }
    }
  }
  // Income proofs: the sample earner, the statements and the filled corner of the tree. Missing entries are skipped below.
  const income = (label, name, ...args) => list.push({ label: `income ${label}`, kind: "data", key: dataKey(c.income.contractId, scv.vec([scv.symbol(name), ...args])) });
  const sample = scv.u256(incomeOwner(DEMO_INCOME_SECRET));
  income("Earner(sample)", "Earner", sample);
  for (let i = 0; i < 40; i++) {
    income(`Payment(sample, ${i})`, "Payment", sample, scv.u32(i));
    income(`Statement(${i + 1})`, "Statement", scv.u64(i + 1));
  }
  for (let level = 0; level <= 16; level++) {
    for (let index = 0; index <= 63 >> level; index++) income(`Node(${level}, ${index})`, "Node", scv.u32(level), scv.u32(index));
  }
  for (const [sym, token] of [
    ["XLM", d.references.nativeXlmSac],
    ["USDC", d.references.usdcSac],
    ["EURC", d.references.eurcSac],
  ]) {
    list.push({ label: `escrow HeldTotal(${sym} SAC)`, kind: "data", key: dataKey(c.escrow.contractId, variant("HeldTotal", scv.address(token))) });
    list.push({ label: `escrow Tracked(${sym} SAC)`, kind: "data", key: dataKey(c.escrow.contractId, variant("Tracked", scv.address(token))) });
  }
  return list;
}

async function liveUntil(entries) {
  const out = new Map();
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    const res = await server.getLedgerEntries(...chunk.map((e) => e.key));
    for (const e of res.entries ?? []) out.set(keyId(e.key), Number(e.liveUntilLedgerSeq ?? 0));
  }
  return out;
}

/* ---------------- funds ---------------- */

async function nativeBalance(pub) {
  const res = await fetch(`${d.horizonUrl ?? TESTNET.horizonUrl}/accounts/${pub}`);
  if (!res.ok) return 0;
  const j = await res.json();
  return Number(j.balances.find((b) => b.asset_type === "native")?.balance ?? 0);
}

/** Testnet only: fund a throwaway account with Friendbot and merge it into the deployer. */
async function ensureFunds(deployer, neededXlm) {
  let balance = await nativeBalance(deployer.publicKey());
  while (balance < neededXlm + RESERVE_XLM) {
    const temp = Keypair.random();
    await friendbotFund(temp.publicKey());
    const acct = await horizon.loadAccount(temp.publicKey());
    const tx = new TransactionBuilder(acct, { fee: "1000", networkPassphrase: TESTNET.networkPassphrase })
      .addOperation(Operation.accountMerge({ destination: deployer.publicKey() }))
      .setTimeout(60)
      .build();
    tx.sign(temp);
    await horizon.submitTransaction(tx);
    balance = await nativeBalance(deployer.publicKey());
    log(`merged a Friendbot-funded Testnet account into the deployer: ${balance.toFixed(2)} XLM`);
  }
  return balance;
}

/* ---------------- extension ---------------- */

/** A classic transaction fee is a uint32 of stroops (about 429 XLM). */
const UINT32_MAX = 4_294_967_295;

function buildExtendTx(account, group, fee = "1000") {
  return new TransactionBuilder(account, { fee, networkPassphrase: TESTNET.networkPassphrase })
    .addOperation(Operation.extendFootprintTtl({ extendTo }))
    .setSorobanData(new SorobanDataBuilder().setReadOnly(group.map((e) => e.key)).build())
    .setTimeout(180)
    .build();
}

/**
 * Code entries cost more rent than a uint32 fee can carry, so they go through
 * `stellar contract extend`, which wraps the transaction in a fee bump (int64
 * fee) exactly like the large Wasm uploads in deploy-testnet.mjs.
 */
function extendCodeWithCli(entry) {
  const r = spawnSync(
    STELLAR,
    ["contract", "extend", "--wasm-hash", entry.wasmHash, "--ledgers-to-extend", String(extendTo), "--source", IDENTITY, "--network", "testnet"],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  const out = `${r.stderr}\n${r.stdout}`;
  if (r.status !== 0) throw new Error(`stellar contract extend failed for ${entry.label}:\n${out}`);
  const outer = /Signing fee bump transaction: ([0-9a-f]{64})/.exec(out)?.[1];
  const inner = /Signing transaction: ([0-9a-f]{64})/.exec(out)?.[1];
  return outer ?? inner ?? null;
}

async function extendGroup(deployer, group) {
  const account = await server.getAccount(deployer.publicKey());
  const sim = await server.simulateTransaction(buildExtendTx(account, group, "100"));
  if (rpc.Api.isSimulationError(sim)) throw new Error(`simulation failed for ${group[0].label}: ${sim.error}`);
  const resourceFee = Number(sim.minResourceFee);
  const feeXlm = (resourceFee + 1000) / 1e7;
  const what = group.length === 1 ? group[0].label : `${group.length} entries (${group[0].label} ...)`;
  const fits = resourceFee + 10_000 <= UINT32_MAX;
  if (!fits && group.length > 1) {
    // Too much rent for one uint32 fee: halve the group and try again.
    const mid = Math.ceil(group.length / 2);
    const a = await extendGroup(deployer, group.slice(0, mid));
    const b = await extendGroup(deployer, group.slice(mid));
    return { feeXlm: a.feeXlm + b.feeXlm, hashes: new Map([...a.hashes, ...b.hashes]) };
  }
  const done = (hash, fee) => ({ feeXlm: fee, hashes: new Map(group.map((e) => [keyId(e.key), hash])) });
  if (dryRun) {
    log(`dry run: ${what} would cost ${feeXlm.toFixed(4)} XLM`);
    return done(null, feeXlm);
  }
  // 10% headroom: the ledger advances between simulation and submission.
  await ensureFunds(deployer, feeXlm * 1.1);
  if (!fits) {
    if (group[0].kind !== "code") throw new Error(`${what}: rent exceeds a uint32 fee`);
    const hash = extendCodeWithCli(group[0]);
    log(`extended ${what} via fee-bumped stellar contract extend: tx ${hash}, rent ~${feeXlm.toFixed(4)} XLM`);
    return done(hash, feeXlm);
  }
  // build() advances the in-memory sequence, so the simulation above used it up.
  const prepared = await server.prepareTransaction(buildExtendTx(await server.getAccount(deployer.publicKey()), group));
  prepared.sign(deployer);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error(`extend rejected for ${what}: ${JSON.stringify(sent.errorResult)}`);
  const final = await server.pollTransaction(sent.hash, { attempts: 40, sleepStrategy: rpc.BasicSleepStrategy });
  if (final.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`extend tx ${sent.hash} failed: ${final.status}`);
  log(`extended ${what}: tx ${sent.hash}, fee ${(Number(prepared.fee) / 1e7).toFixed(4)} XLM`);
  return done(sent.hash, Number(prepared.fee) / 1e7);
}

/** Average ledger close time over the last ~1,000 ledgers, from Horizon. */
async function secondsPerLedger() {
  try {
    const page = await horizon.ledgers().order("desc").limit(1).call();
    const top = page.records[0];
    const old = await horizon.ledgers().ledger(top.sequence - 1000).call();
    const s = (Date.parse(top.closed_at) - Date.parse(old.closed_at)) / 1000 / 1000;
    return s > 1 && s < 30 ? s : 5;
  } catch {
    return 5;
  }
}

async function main() {
  const deployerPublic = execFileSync(STELLAR, ["keys", "address", IDENTITY], { encoding: "utf8" }).trim();
  const deployer = Keypair.fromSecret(execFileSync(STELLAR, ["keys", "show", IDENTITY], { encoding: "utf8" }).trim());
  if (deployer.publicKey() !== deployerPublic) throw new Error("identity mismatch");
  const latest = await server.getLatestLedger();
  log(`deployer ${deployerPublic} (${IDENTITY}), ledger ${latest.sequence}, extend to +${extendTo.toLocaleString("en-US")} ledgers${dryRun ? " (dry run)" : ""}`);

  const wanted = wantedEntries();
  const before = await liveUntil(wanted);
  const existing = wanted.filter((e) => before.has(keyId(e.key)));
  const missing = wanted.filter((e) => !before.has(keyId(e.key)) && e.kind !== "data");
  if (missing.length) throw new Error(`missing or archived entries: ${missing.map((e) => e.label).join(", ")}`);
  const target = latest.sequence + extendTo;
  const todo = existing.filter((e) => before.get(keyId(e.key)) < target - 100);
  log(`${existing.length} live entries found, ${todo.length} need extension`);

  const txByKey = new Map();
  let totalFee = 0;
  const code = todo.filter((e) => e.kind === "code");
  const rest = todo.filter((e) => e.kind !== "code");
  const groups = [...code.map((e) => [e])];
  for (let i = 0; i < rest.length; i += DATA_BATCH) groups.push(rest.slice(i, i + DATA_BATCH));
  for (const g of groups) {
    const r = await extendGroup(deployer, g);
    totalFee += r.feeXlm;
    for (const [k, h] of r.hashes) txByKey.set(k, h);
  }

  const after = dryRun ? before : await liveUntil(existing);
  const spl = await secondsPerLedger();
  const now = await server.getLatestLedger();
  const rows = existing.map((e) => {
    const lu = after.get(keyId(e.key)) ?? 0;
    const eta = new Date(Date.now() + (lu - now.sequence) * spl * 1000).toISOString();
    return { label: e.label, kind: e.kind, liveUntilLedger: lu, estimatedExpiry: eta, txHash: txByKey.get(keyId(e.key)) ?? null };
  });
  console.log("");
  for (const r of rows) console.log(`${r.label.padEnd(48)} liveUntilLedger ${String(r.liveUntilLedger).padStart(9)}  ~${r.estimatedExpiry.slice(0, 10)}`);
  console.log(`\n${dryRun ? "estimated" : "paid"} rent: ${totalFee.toFixed(4)} XLM, average ledger close ${spl.toFixed(2)} s`);

  if (!dryRun) {
    const fresh = JSON.parse(readFileSync(DEPLOYMENTS, "utf8"));
    fresh.ttl = {
      extendedAt: new Date().toISOString(),
      ledger: now.sequence,
      extendToLedgers: extendTo,
      secondsPerLedger: Number(spl.toFixed(3)),
      rentPaidXlm: Number(totalFee.toFixed(7)),
      entries: rows,
    };
    writeFileSync(DEPLOYMENTS, JSON.stringify(fresh, null, 2) + "\n");
    log("recorded liveUntilLedger values in deployments/testnet.json");
  }
}

main().catch((e) => {
  console.error("[extend-ttl] FAILED:", e?.stack ?? e);
  process.exit(1);
});
