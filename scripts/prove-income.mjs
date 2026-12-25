#!/usr/bin/env node
/**
 * Proof #34: an income shown without the clients behind it.
 *
 *   1. A freelancer's new passkey account is paid through two invoices.
 *   2. The passkey signs once and `paidmark-income.add` counts both; a second
 *      attempt to count them is refused.
 *   3. A zero-knowledge proof is made here, as the browser makes it, for a
 *      round amount below the sum. The contract checks it and writes the
 *      statement. The freelancer's account is in no part of that transaction.
 *   4. The same proof is refused for one dollar more, for an earlier date and
 *      for somebody else's purpose. No proof at all exists for more than the
 *      sum: the circuit has no solution.
 *
 * Usage: node scripts/prove-income.mjs   (needs pnpm build and the deployer .env)
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  bytesToHex,
  createSoftwarePasskey,
  encodeProof,
  explorerTx,
  hexToBytes,
  incomeInputs,
  incomeOwner,
  incomeSince,
  newIncomeSecret,
  purposeHash,
  sigDataToJson,
  signWithSoftwarePasskey,
} from "../packages/sdk/dist/index.js";
import { ROOT, call, readDeployment, startApi, writeDeployment } from "./live-api.mjs";

const { groth16 } = createRequire(join(ROOT, "circuits", "package.json"))("snarkjs");
const FILES = [join(ROOT, "apps/web/public/zk/income.wasm"), join(ROOT, "apps/web/public/zk/income.zkey")];
const STEP = 34;
const PURPOSE = "Flat 12, application of a sample tenant";
const DAY = 86_400;
const log = (m) => console.log(`[income] ${m}`);
const assert = (ok, message) => {
  if (!ok) throw new Error(message);
};
const dollars = (e7) => (Number(e7) / 1e7).toFixed(2);
/** The message of a call that must fail, or null when it went through. */
const refusalOf = async (attempt) => {
  try {
    await attempt();
    return null;
  } catch (e) {
    return e.message;
  }
};

const api = await startApi();
try {
  const post = (path, body) => call(api.base, "POST", path, body);
  const read = (path) => call(api.base, "GET", path);
  const passkey = await createSoftwarePasskey("paidmark.local");
  const { accountAddress: account } = await post("/api/passkey/deploy", {
    credentialIdHex: bytesToHex(passkey.credentialId),
    publicKeyHex65: bytesToHex(passkey.publicKey),
    fundTestXlm: false,
    rpId: passkey.rpId,
  });
  log(`the freelancer's account is ${account}`);

  const paid = [];
  for (const amount of ["2", "3"]) {
    const { invoiceId } = await post("/api/invoices/create", {
      reference: `Illustration ${paid.length + 1}`,
      currency: "EUR",
      amount,
      pay: "USDC",
      milestones: [{ label: "Final files", bps: 10_000 }],
      splits: [{ recipient: account, bps: 10_000 }],
    });
    await post(`/api/invoices/${invoiceId}/fund-demo`, {});
    const released = await post(`/api/invoices/${invoiceId}/release`, { milestoneIndex: 0, mode: "demo" });
    paid.push({ invoiceId, releaseTx: released.txHash });
    log(`invoice #${invoiceId} paid ${amount} EUR to it (${released.txHash})`);
  }

  const mine = await read(`/api/income/accounts/${account}`);
  assert(mine.owner === null && mine.countable.length === 2, `countable: ${JSON.stringify(mine)}`);
  const invoices = mine.countable.map((c) => c.invoiceId);
  const secret = newIncomeSecret();
  const owner = String(incomeOwner(secret));
  const prepare = () => post(`/api/income/accounts/${account}/prepare`, { owner, invoices });
  const prep = await prepare();
  const signature = await signWithSoftwarePasskey(passkey, hexToBytes(prep.challengeHex32));
  const added = await post("/api/income/submit", { requestId: prep.requestId, ...sigDataToJson(signature) });
  log(`counted with one signature (${added.txHash})`);
  const twice = await refusalOf(prepare);
  assert(twice, "the same invoices were counted twice");
  log(`a second count is refused: ${twice}`);

  const o = await read(`/api/income/openings/${owner}`);
  const opening = {
    root: BigInt(o.root),
    index: o.index,
    siblings: o.siblings.map(BigInt),
    start: BigInt(o.start),
    payments: o.payments.map((p) => ({ usdE7: BigInt(p.usdE7), paidAt: BigInt(p.paidAt) })),
  };
  const since = (Math.floor(Date.now() / 1000 / DAY) - 30) * DAY;
  const sum = incomeSince(opening.payments, BigInt(since));
  const min = (sum / 10_000_000n) * 10_000_000n;
  const purpose = await purposeHash(PURPOSE);
  const inputs = incomeInputs(secret, opening, { minUsdE7: min, since: BigInt(since), purpose });
  const started = Date.now();
  const { proof } = await groth16.fullProve(inputs, ...FILES);
  const provingMs = Date.now() - started;
  const claim = { minUsdE7: String(min), since, purposeHex: bytesToHex(purpose), root: o.root, proof: encodeProof(proof) };
  const statement = await post("/api/income/statements", claim);
  assert(statement.minUsdE7 === claim.minUsdE7 && statement.purposeHex === claim.purposeHex, `the ledger says ${JSON.stringify(statement)}`);
  log(`statement ${statement.id}: at least $${dollars(min)} of $${dollars(sum)} (${statement.txHash}), proof made in ${provingMs} ms`);

  const refusals = [];
  for (const [label, change] of [
    ["one dollar more", { minUsdE7: String(min + 10_000_000n) }],
    ["a day earlier", { since: since - DAY }],
    ["another purpose", { purposeHex: bytesToHex(await purposeHash("Flat 12, application of another person")) }],
  ]) {
    const r = await post("/api/income/check", { ...claim, ...change });
    assert(!r.accepted, `accepted with ${label}`);
    refusals.push({ label, code: r.code });
    log(`refused with ${label}: ${r.code}`);
  }
  assert(await refusalOf(() => groth16.fullProve({ ...inputs, minUsd: String(sum + 1n) }, ...FILES)), "the circuit accepted more than the sum");
  refusals.push({ label: "a new proof for more than the sum", code: "the circuit has no solution" });

  const dep = readDeployment();
  dep.proofs = [
    ...dep.proofs.filter((p) => p.step !== STEP),
    {
      step: STEP,
      title: `paidmark-income.prove, statement ${statement.id}: an account paid by two invoices shows an income of at least $${dollars(min)} with a zero-knowledge proof; the account, the invoices and the exact sum are in no part of the transaction`,
      txHash: statement.txHash,
      ledger: statement.tx.ledger,
      explorerUrl: explorerTx(statement.txHash),
      cpuInstructions: statement.tx.cpuInstructions,
      feeChargedStroops: statement.tx.feeSponsoredStroops,
      feeBumped: statement.tx.feeBumped,
      feeSource: statement.tx.feeSource,
      passkeyAuthEntries: 0,
      contract: "paidmark-income",
      statementId: statement.id,
      purpose: PURPOSE,
      provingMs,
      refusals,
      relatedTxs: [
        ...paid.map((p) => ({ label: `release_milestone #${p.invoiceId}`, txHash: p.releaseTx })),
        { label: "add, signed by the freelancer's passkey", txHash: added.txHash },
      ],
    },
  ].sort((a, b) => a.step - b.step);
  writeDeployment(dep);
  log(`recorded Proof #${STEP} in deployments/testnet.json`);
} finally {
  api.stop();
}
process.exit(0); // snarkjs keeps its worker threads
