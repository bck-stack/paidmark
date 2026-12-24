import { checkProofs, explorerTx, type Deployment, type ReadTransaction } from "@paidmark/sdk";
import type { Print } from "./commands.js";

/** Prints one line per proof and returns whether the ledger confirms all of them. Needs no key. */
export async function cmdProofs(read: ReadTransaction, d: Deployment, print: Print, json = false): Promise<boolean> {
  const checks = await checkProofs(read, d);
  const ok = checks.every((c) => c.problems.length === 0);
  if (json) {
    print(JSON.stringify({ ok, checks }, null, 2));
    return ok;
  }
  for (const c of checks) {
    print(`${c.problems.length ? "MISMATCH" : "ok      "} #${String(c.step).padEnd(3)} ${c.call.padEnd(48)} ${explorerTx(c.txHash)}`);
    for (const p of c.problems) print(`             ${p}`);
  }
  const n = checks.reduce((sum, c) => sum + c.transactions, 0);
  print(ok ? `The ledger confirms all ${checks.length} proofs (${n} transactions).` : `${checks.filter((c) => c.problems.length).length} of ${checks.length} proofs do not match the ledger.`);
  return ok;
}
