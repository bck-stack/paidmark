#!/usr/bin/env node
/**
 * Writes the tables of docs/TECHNICAL.md that repeat deployments/testnet.json:
 * contracts, proof transactions and what each step cost.
 *
 *   node scripts/update-docs.mjs           write them
 *   node scripts/update-docs.mjs --check   fail when a table is out of date, or
 *                                          a document links to a transaction or
 *                                          contract that is not on record
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DOC = "docs/TECHNICAL.md";
const DOCS = ["README.md", "ARCHITECTURE.md", "SECURITY.md", "DIFFICULTIES.md", "AUDIT_REPORT.md", "CONTRIBUTING.md", DOC];
const EXPLORER = "https://stellar.expert/explorer/testnet";

const n = (v) => (v ? Number(v).toLocaleString("en-US") : "");
const txLink = (hash) => `[${hash.slice(0, 10)}...](${EXPLORER}/tx/${hash})`;
const short = (text) => text.replace(/\b([CGW][A-Z2-7]{55,68})\b/g, (a) => `\`${a.slice(0, 4)}...${a.slice(-4)}\``);
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${" --- |".repeat(head.length)}`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");

function contracts(dep) {
  const c = dep.contracts;
  const fixed = (name, x) => [`\`${name}\``, `[\`${x.contractId}\`](${EXPLORER}/contract/${x.contractId})`, `\`${x.wasmHash.slice(0, 8)}...${x.wasmHash.slice(-4)}\``, `${n(x.wasmBytes)} B`];
  const many = (name, who, x) => [`\`${name}\``, who, `\`${x.wasmHash.slice(0, 8)}...${x.wasmHash.slice(-4)}\``, `${n(x.wasmBytes)} B`];
  return table(
    ["Contract", "Contract id", "Wasm hash", "Size"],
    [
      fixed("paidmark-escrow", c.escrow),
      fixed("paidmark-account-factory", c.accountFactory),
      fixed("paidmark-fx-guard", c.fxGuard),
      fixed("paidmark-income", c.income),
      many("paidmark-passkey-account", "one per user, deployed by the factory", c.passkeyAccount),
      many("paidmark-deposit-box", "one per invoice and payer, deployed by the escrow", c.depositBox),
    ],
  );
}

const proofs = (dep) =>
  table(
    ["#", "What happened", "Transaction", "CPU instructions", "`__check_auth`"],
    dep.proofs.map((p) => {
      const what = short(p.title).replace(/^paidmark-([a-z-]+)\.([a-z_]+)/, "`$1.$2`");
      const before = (p.relatedTxs ?? []).map((r) => `[${r.label}](${EXPLORER}/tx/${r.txHash})`).join(", ");
      return [p.step, before ? `${what}. Also: ${before}` : what, txLink(p.txHash), n(p.cpuInstructions), n(p.checkAuthCpuInstructions)];
    }),
  );

const STEPS = [
  [2, "Open a passkey account", "nobody yet, the passkey is made on the device"],
  [4, "Create an invoice with two milestones and three recipients", "the studio"],
  [5, "Pay it in XLM", "the client's passkey"],
  [12, "Pay it in USDC", "the client's passkey"],
  [6, "Approve the first milestone, three payouts", "the client's passkey"],
  [7, "Approve the last milestone, three payouts", "the client's passkey"],
  [32, "Pay out a locked file that the client's device has opened", "nobody, the device shows its secret"],
  [35, "Prove that one piece of a file is spoiled and return the money", "nobody, the piece is the proof"],
  [19, "Settle money sent by plain transfer", "nobody, the transfer was enough"],
  [20, "Return a transfer that came too late", "nobody, anyone may send it"],
  [21, "Decide a dispute", "the arbiter"],
  [33, "Open the second sealed offer and pay the middle", "nobody, both seals were signed before"],
  [34, "Check an income proof and write it down", "nobody, the proof is enough"],
  [14, "Put the proposed passkey on an account after the wait", "nobody, the guardian proposed it before"],
];
const xlm = (stroops) => (Number(stroops) / 1e7).toFixed(5);

function costs(dep) {
  const by = new Map(dep.proofs.map((p) => [p.step, p]));
  const rows = STEPS.filter(([s]) => by.get(s)?.feeChargedStroops).map(([s, what, who]) => [what, xlm(by.get(s).feeChargedStroops), who, txLink(by.get(s).txHash)]);
  const whole = [4, 5, 6, 7].reduce((sum, s) => sum + Number(by.get(s).feeChargedStroops), 0);
  return `${table(["Step", "Fee in XLM", "Signed by", "Transaction"], rows)}\n\nInvoice #1001 cost ${xlm(whole)} XLM from creation to the last payout, in four transactions, whatever the size of the invoice.`;
}

const PARTS = { contracts, proofs, costs };

export function render(text, dep) {
  for (const [name, make] of Object.entries(PARTS)) {
    const [open, close] = [`<!-- ${name}: written by scripts/update-docs.mjs -->`, `<!-- end of ${name} -->`];
    const [a, b] = [text.indexOf(open), text.indexOf(close)];
    if (a < 0 || b < a) throw new Error(`${DOC} has no place for ${name}`);
    text = `${text.slice(0, a + open.length)}\n${make(dep)}\n${text.slice(b)}`;
  }
  return text;
}

/** Everything in the documents that disagrees with the record. */
export function docProblems() {
  const record = readFileSync(join(ROOT, "deployments", "testnet.json"), "utf8");
  const known = record + readFileSync(join(ROOT, "deployments", "live-runs.json"), "utf8");
  const problems = [];
  const text = readFileSync(join(ROOT, DOC), "utf8").replace(/\r\n/g, "\n");
  if (render(text, JSON.parse(record)) !== text) problems.push(`${DOC}: a table differs from deployments/testnet.json; run node scripts/update-docs.mjs`);
  for (const doc of DOCS) {
    for (const [, id] of readFileSync(join(ROOT, doc), "utf8").matchAll(/explorer\/testnet\/(?:tx|contract|account)\/([0-9A-Za-z]+)/g)) {
      if (!known.includes(id)) problems.push(`${doc}: ${id.slice(0, 12)}... is linked but not on record`);
    }
  }
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (process.argv.includes("--check")) {
    const problems = docProblems();
    problems.forEach((p) => console.error(p));
    process.exit(problems.length ? 1 : 0);
  }
  const path = join(ROOT, DOC);
  writeFileSync(path, render(readFileSync(path, "utf8").replace(/\r\n/g, "\n"), JSON.parse(readFileSync(join(ROOT, "deployments", "testnet.json"), "utf8"))));
  console.log(`${DOC} is up to date`);
}
