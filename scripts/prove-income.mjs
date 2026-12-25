#!/usr/bin/env node
/**
 * Proof #34: an income shown without the clients behind it.
 *
 *   1. Three clients, each with a passkey account of their own, pay a freelancer's new
 *      account through three invoices. They also buy something from the demo studio, so
 *      that the sample income on the site has more than one payer.
 *   2. The freelancer's passkey signs once and `paidmark-income.add` counts all three; a second
 *      attempt to count them is refused.
 *   3. A zero-knowledge proof is made here, as the browser makes it, for a
 *      round amount below the sum and for three different payers. The contract
 *      checks it and writes the statement. The freelancer's account is in no
 *      part of that transaction.
 *   4. The same proof is refused for one dollar more, for one payer more, for an
 *      earlier date and for somebody else's purpose. Sent a second time it gets its
 *      old number and no second statement. No proof at all exists for more than the
 *      sum or more payers: the circuit has no solution.
 *
 * Usage: node scripts/prove-income.mjs   (needs pnpm build and the deployer .env)
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  DEMO_INCOME_SECRET,
  bytesToHex,
  createSoftwarePasskey,
  encodeProof,
  explorerTx,
  hexToBytes,
  incomeInputs,
  incomeNullifier,
  incomeOwner,
  incomeSince,
  newIncomeSecret,
  payersSince,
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
  const open = async (fundTestXlm) => {
    const passkey = await createSoftwarePasskey("paidmark.local");
    const { accountAddress } = await post("/api/passkey/deploy", { credentialIdHex: bytesToHex(passkey.credentialId), publicKeyHex65: bytesToHex(passkey.publicKey), fundTestXlm, rpId: passkey.rpId });
    const sign = async (prep) => ({ requestId: prep.requestId, ...sigDataToJson(await signWithSoftwarePasskey(passkey, hexToBytes(prep.challengeHex32))) });
    return { address: accountAddress, sign };
  };
  const freelancer = await open(false);
  const account = freelancer.address;
  log(`the freelancer's account is ${account}`);

  /** An invoice from start to payout. Without `splits` it pays the demo studio. */
  const work = async (client, reference, amount, splits) => {
    const { invoiceId } = await post("/api/invoices/create", { reference, currency: "EUR", amount, pay: "XLM", milestones: [{ label: "Final files", bps: 10_000 }], payer: client.address, splits });
    await post(`/api/invoices/${invoiceId}/fund/submit`, await client.sign(await post(`/api/invoices/${invoiceId}/fund/prepare`, { payer: client.address })));
    const { txHash } = await post(`/api/invoices/${invoiceId}/release/submit`, await client.sign(await post(`/api/invoices/${invoiceId}/release/prepare`, { milestoneIndex: 0 })));
    return { invoiceId, releaseTx: txHash };
  };
  const paid = [];
  for (const [n, amount] of ["2", "3", "2"].entries()) {
    const client = await open(true);
    const done = await work(client, `Illustration ${n + 1}`, amount, [{ recipient: account, bps: 10_000 }]);
    paid.push(done);
    const sample = await work(client, `Poster ${n + 1}`, "2");
    log(`${client.address} paid ${amount} EUR to the freelancer (#${done.invoiceId}, ${done.releaseTx}) and 2 EUR to the demo studio (#${sample.invoiceId})`);
  }

  const mine = await read(`/api/income/accounts/${account}`);
  assert(mine.owner === null && mine.countable.length === paid.length, `countable: ${JSON.stringify(mine)}`);
  const invoices = mine.countable.map((c) => c.invoiceId);
  const secret = newIncomeSecret();
  const owner = String(incomeOwner(secret));
  const prepare = () => post(`/api/income/accounts/${account}/prepare`, { owner, invoices });
  const added = await post("/api/income/submit", await freelancer.sign(await prepare()));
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
    payments: o.payments.map((p) => ({ usdE7: BigInt(p.usdE7), paidAt: BigInt(p.paidAt), payer: p.payer })),
  };
  const since = (Math.floor(Date.now() / 1000 / DAY) - 30) * DAY;
  const sum = incomeSince(opening.payments, BigInt(since));
  const min = (sum / 10_000_000n) * 10_000_000n;
  const minPayers = payersSince(opening.payments, BigInt(since));
  assert(minPayers === paid.length, `the contract counted ${minPayers} payers, not ${paid.length}`);
  const purpose = await purposeHash(PURPOSE);
  const said = { minUsdE7: min, since: BigInt(since), minPayers, purpose };
  const inputs = incomeInputs(secret, opening, said);
  const started = Date.now();
  const { proof } = await groth16.fullProve(inputs, ...FILES);
  const provingMs = Date.now() - started;
  const claim = { minUsdE7: String(min), since, minPayers, purposeHex: bytesToHex(purpose), nullifier: String(incomeNullifier(secret, said)), root: o.root, proof: encodeProof(proof) };
  const statement = await post("/api/income/statements", claim);
  assert(statement.minUsdE7 === claim.minUsdE7 && statement.minPayers === minPayers && statement.purposeHex === claim.purposeHex, `the ledger says ${JSON.stringify(statement)}`);
  log(`statement ${statement.id}: at least $${dollars(min)} of $${dollars(sum)} from ${minPayers} payers (${statement.txHash}), proof made in ${provingMs} ms`);

  const refusals = [];
  for (const [label, change] of [
    ["one dollar more", { minUsdE7: String(min + 10_000_000n) }],
    ["one payer more", { minPayers: minPayers + 1 }],
    ["a day earlier", { since: since - DAY }],
    ["another purpose", { purposeHex: bytesToHex(await purposeHash("Flat 12, application of another person")) }],
  ]) {
    const r = await post("/api/income/check", { ...claim, ...change });
    assert(!r.accepted, `accepted with ${label}`);
    refusals.push({ label, code: r.code });
    log(`refused with ${label}: ${r.code}`);
  }
  const again = await post("/api/income/statements", claim);
  assert(again.id === statement.id && again.provedAt === statement.provedAt, `the same proof made statement ${again.id}, not ${statement.id}`);
  log(`the same proof again: still statement ${again.id}`);
  assert(await refusalOf(() => groth16.fullProve({ ...inputs, minUsd: String(sum + 1n) }, ...FILES)), "the circuit accepted more than the sum");
  assert(await refusalOf(() => groth16.fullProve({ ...inputs, minPayers: String(minPayers + 1) }, ...FILES)), "the circuit accepted more payers than there are");
  refusals.push({ label: "a new proof for more than the sum or more payers", code: "the circuit has no solution" });

  const sample = await read(`/api/income/openings/${incomeOwner(DEMO_INCOME_SECRET)}`);
  const samplePayers = new Set(sample.payments.map((p) => p.payer)).size;
  assert(samplePayers >= paid.length, `the demo studio's income has ${samplePayers} payers`);
  log(`the demo studio's income has ${sample.payments.length} payments from ${samplePayers} payers`);

  const dep = readDeployment();
  dep.proofs = [
    ...dep.proofs.filter((p) => p.step !== STEP),
    {
      step: STEP,
      title: `paidmark-income.prove, statement ${statement.id}: an account paid by three clients shows an income of at least $${dollars(min)} from at least ${minPayers} different payers with a zero-knowledge proof; the account, the clients, the invoices and the exact sum are in no part of the transaction`,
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
