import { readFileSync } from "node:fs";
import { fromE7, lookAtAccount, moveMoney, parseRecoveryFile, type PaidmarkStellar } from "@paidmark/sdk";

const waitText = (secs: number) => (secs % 86_400 === 0 ? `${secs / 86_400} days` : secs % 3_600 === 0 ? `${secs / 3_600} hours` : `${secs} seconds`);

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
  const at = (secs: number) => new Date(secs * 1000).toISOString().replace(".000", "");
  if (account.pending) print(`Waiting  a new key takes over at ${at(account.pending.readyAt)}; the key in use can stop it until then`);
  if (to === undefined) {
    print("Add --to <G... or C... address> to move all of it there. The key on the lost device stops working then.");
    if (account.recoveryDelaySecs > 0) print(`This account waits ${waitText(account.recoveryDelaySecs)} before a new key takes over.`);
    return true;
  }
  const r = await moveMoney(chain, file, String(to), (step) => print(`${step}...`));
  if ("waitUntil" in r) {
    print(`Asked    the new key takes over at ${at(r.waitUntil)}. Run the same command after that to move the money.`);
    return true;
  }
  for (const t of r.recovery) print(`New key  ${t.explorerUrl}`);
  for (const s of r.sent) print(`Sent     ${fromE7(s.amount)} ${s.symbol}  ${s.explorerUrl}`);
  for (const f of r.failed) print(`Not sent ${fromE7(f.amount)} ${f.symbol}: ${f.reason}`);
  return r.failed.length === 0;
}
