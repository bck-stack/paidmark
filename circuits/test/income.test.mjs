import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { incomeInputs, incomeNullifier, incomeOwner, purposeHash } from "@paidmark/sdk";
import * as snarkjs from "snarkjs";
import { IncomeTree } from "../ledger.mjs";

const path = (p) => fileURLToPath(new URL(p, import.meta.url));
const wasm = path("../../apps/web/public/zk/income.wasm");
const zkey = path("../../apps/web/public/zk/income.zkey");
const key = JSON.parse(readFileSync(path("../verification-key.json"), "utf8"));
const usd = (n) => BigInt(n) * 10_000_000n;
const MINE = 1234567n;
const THEIRS = 7654321n;
const pay = (dollars, paidAt, client = 0) => ({ usdE7: usd(dollars), paidAt: BigInt(paidAt), payer: client + 1 });

const tree = new IncomeTree();
tree.add(incomeOwner(THEIRS), [pay(9000, 5000)]);
tree.add(incomeOwner(MINE), [pay(100, 1000), pay(700, 2000), pay(800, 3000, 1)]);
tree.add(incomeOwner(99n), [pay(1, 1)]);
const opening = tree.opening(incomeOwner(MINE));
const statement = { minUsdE7: usd(1500), since: 2000n, minPayers: 2, purpose: await purposeHash("Flat 12") };
const good = () => incomeInputs(MINE, opening, statement);
const prove = (input) => snarkjs.groth16.fullProve(input, wasm, zkey);
const refused = (input) => assert.rejects(snarkjs.wtns.calculate(input, wasm, { type: "mem" }), /Assert Failed/);
after(() => globalThis.curve_bn128?.terminate());

test("a true statement is proved, and only for its own amount, date, payers, root, reader and number", async () => {
  const { proof, publicSignals } = await prove(good());
  assert.equal(await snarkjs.groth16.verify(key, publicSignals, proof), true);
  for (let i = 0; i < 6; i++) {
    const other = publicSignals.with(i, String(BigInt(publicSignals[i]) + 1n));
    assert.equal(await snarkjs.groth16.verify(key, other, proof), false, `public input ${i}`);
  }
});

test("nothing in the public part tells which earner it is", async () => {
  const { publicSignals } = await prove(good());
  assert.deepEqual(publicSignals.slice(0, 4), [String(opening.root), String(statement.minUsdE7), "2000", "2"]);
  assert.equal(publicSignals.length, 6);
});

test("more than was earned since the date is refused", async () => {
  await refused({ ...good(), minUsd: String(usd(1500) + 1n) });
  assert.throws(() => incomeInputs(MINE, opening, { ...statement, minUsdE7: usd(1501) }), /less than this amount/);
});

test("a payment before the date cannot be counted", async () => {
  const input = good();
  await refused({ ...input, counted: input.counted.with(0, "1") });
});

test("an amount, a date or an extra payment that is not on the ledger changes the root", async () => {
  const input = good();
  await refused({ ...input, usd: input.usd.with(1, String(usd(9999))) });
  await refused({ ...input, paidAt: input.paidAt.with(0, "2500"), counted: input.counted.with(0, "1") });
  await refused({ ...input, used: input.used.with(3, "1"), counted: input.counted.with(3, "1"), usd: input.usd.with(3, String(usd(800))), paidAt: input.paidAt.with(3, "3000") });
});

test("a payment outside the chain cannot be counted, and a selector is 0 or 1", async () => {
  const input = good();
  await refused({ ...input, counted: input.counted.with(5, "1"), usd: input.usd.with(5, String(usd(5000))), paidAt: input.paidAt.with(5, "3000") });
  await refused({ ...input, counted: input.counted.with(2, "2") });
  await refused({ ...input, used: input.used.with(2, "2") });
});

test("somebody else's income needs somebody else's secret", async () => {
  const theirs = incomeInputs(THEIRS, tree.opening(incomeOwner(THEIRS)), { ...statement, minPayers: 1, minUsdE7: usd(9000) });
  // The number of the statement would fit the other secret; the leaf does not.
  await refused({ ...theirs, secret: String(MINE), nullifier: String(incomeNullifier(MINE, { ...statement, minPayers: 1, minUsdE7: usd(9000) })) });
});

test("one client who pays twice is one payer", async () => {
  const input = good();
  await refused({ ...input, minPayers: "3" });
  // Both payments of the same client marked.
  const same = new IncomeTree();
  same.add(incomeOwner(MINE), [pay(700, 2000), pay(800, 3000)]);
  const twice = incomeInputs(MINE, same.opening(incomeOwner(MINE)), { ...statement, minPayers: 1 });
  await snarkjs.wtns.calculate(twice, wasm, { type: "mem" });
  const two = { minPayers: "2", nullifier: String(incomeNullifier(MINE, statement)) };
  await refused({ ...twice, ...two });
  await refused({ ...twice, ...two, fresh: twice.fresh.with(1, "1") });
  // A payment from before the date, or one that does not exist, as the second payer.
  await refused({ ...twice, ...two, fresh: twice.fresh.with(5, "1") });
  await refused({ ...twice, ...two, fresh: twice.fresh.with(0, "2") });
  await refused({ ...twice, payer: twice.payer.with(1, "2") });
});

test("a date cannot borrow from the number of the payer", async () => {
  const input = good();
  // The same hash input, split in another place.
  const later = String(BigInt(input.paidAt[2]) + (1n << 34n));
  await refused({ ...input, paidAt: input.paidAt.with(2, later), payer: input.payer.with(2, "1") });
});

test("a statement has one number", async () => {
  const input = good();
  await refused({ ...input, nullifier: String(BigInt(input.nullifier) + 1n) });
});

test("with more than 32 payments the last 32 count", async () => {
  const many = new IncomeTree();
  many.add(incomeOwner(MINE), Array.from({ length: 40 }, (_, i) => pay(10, 1000 + i)));
  const last = many.opening(incomeOwner(MINE));
  assert.equal(last.payments.length, 32);
  await snarkjs.wtns.calculate(incomeInputs(MINE, last, { ...statement, minPayers: 1, minUsdE7: usd(320), since: 0n }), wasm, { type: "mem" });
  assert.throws(() => incomeInputs(MINE, last, { ...statement, minUsdE7: usd(321), since: 0n }), /less than/);
});
