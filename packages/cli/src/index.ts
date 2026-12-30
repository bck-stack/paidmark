#!/usr/bin/env node
import { PaidmarkStellar, describeContractError, horizonReader } from "@paidmark/sdk";
import {
  HELP,
  cmdAudit,
  cmdAddress,
  cmdInvoice,
  cmdQuote,
  cmdStatus,
  cmdVerifyPasskey,
  findDeployment,
  loadDeployment,
  parseArgs,
} from "./commands.js";
import { cmdVerifyDeployment } from "./deployment-check.js";
import { cmdProofs } from "./proof-check.js";
import { cmdRescue } from "./rescue.js";
import { paint, runTry, stepText, summaryText } from "./try.js";

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const print = (l: string): void => console.log(l);
  if (args.command === "help" || args.flags.help) {
    print(HELP);
    return;
  }
  if (args.command === "rescue") {
    // Needs nothing of this repository: the file names the account and the network.
    if (!(await cmdRescue(new PaidmarkStellar(), args.positional[0], args.flags.to, print))) process.exitCode = 1;
    return;
  }
  const deployment = loadDeployment(findDeployment(process.cwd(), args.flags.deployments as string | undefined));
  const chain = new PaidmarkStellar({ rpcUrl: deployment.rpcUrl, readSource: deployment.deployer });
  const json = Boolean(args.flags.json);
  switch (args.command) {
    case "try": {
      const c = paint(Boolean(process.stdout.isTTY) && !process.env.NO_COLOR);
      if (!json) print(`\nTwo sales on the public Stellar Testnet, about a minute. Test money only.\n`);
      const r = await runTry(deployment, { file: args.positional[0], ...(json ? {} : { onStep: (s, i) => print(stepText(s, i, c)) }) });
      print(json ? JSON.stringify(r, null, 2) : summaryText(r, c));
      return;
    }
    case "status":
      return cmdStatus(chain, deployment, print, json);
    case "quote":
      await cmdQuote(chain, deployment, args.flags, print);
      return;
    case "address":
      cmdAddress(deployment, args.positional[0], print);
      return;
    case "invoice":
      await cmdInvoice(chain, deployment, args.positional[0], print, json);
      return;
    case "verify-passkey":
      await cmdVerifyPasskey(chain, deployment, print);
      return;
    case "audit":
      if (!(await cmdAudit(chain, deployment, print, json))) process.exitCode = 1;
      return;
    case "verify-deployment":
      if (!(await cmdVerifyDeployment(chain.server, deployment, args.flags, print))) process.exitCode = 1;
      return;
    case "proofs":
      if (!(await cmdProofs(horizonReader(deployment.horizonUrl), deployment, print, json))) process.exitCode = 1;
      return;
    default:
      print(`unknown command: ${args.command}\n`);
      print(HELP);
      process.exitCode = 1;
  }
}

main().catch((e: unknown) => {
  console.error(`error: ${describeContractError(e instanceof Error ? e.message : String(e))}`);
  process.exit(1);
});
