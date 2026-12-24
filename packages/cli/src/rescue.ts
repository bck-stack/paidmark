import { readFileSync } from "node:fs";
import { fromE7, lookAtAccount, moveMoney, parseRecoveryFile, type PaidmarkStellar } from "@paidmark/sdk";

/**
 * `paidmark rescue <file> [--to <address>]`: uses the owner's recovery key and a public Stellar
 * RPC server, nothing of Paidmark's. Without `--to` it only reads. False when something stayed behind.
 */
export async function cmdRescue(chain: PaidmarkStellar, path: string | undefined, to: string | boolean | undefined, print: (line: string) => void): Promise<boolean> {
  if (!path) throw new Error("usage: paidmark rescue <recovery file> [--to <G... or C... address>]");
  const file = parseRecoveryFile(readFileSync(path, "utf8"));
  const account = await lookAtAccount(chain, file.account);
  print(`Account  ${file.account}`);
  print(`Holds    ${account.holds.map((h) => `${fromE7(h.amount)} ${h.symbol}`).join(", ") || "nothing"}`);
  if (!file.recoveryKey) {
    print("This file holds a code for Paidmark's recovery helper, so it works on the website only.");
    return to === undefined;
  }
  if (to === undefined) {
    print("Add --to <G... or C... address> to move all of it there. The key on the lost device stops working then.");
    return true;
  }
  const r = await moveMoney(chain, file, String(to), (step) => print(`${step}...`));
  print(`New key  ${r.rotation.explorerUrl}`);
  for (const s of r.sent) print(`Sent     ${fromE7(s.amount)} ${s.symbol}  ${s.explorerUrl}`);
  for (const f of r.failed) print(`Not sent ${fromE7(f.amount)} ${f.symbol}: ${f.reason}`);
  return r.failed.length === 0;
}
