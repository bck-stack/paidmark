#!/usr/bin/env node
import { WaybillStellar, describeContractError } from "@waybill/sdk";
import {
  HELP,
  cmdAddress,
  cmdInvoice,
  cmdQuote,
  cmdStatus,
  cmdVerifyPasskey,
  findDeployment,
  loadDeployment,
  parseArgs,
} from "./commands.js";

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const print = (l: string): void => console.log(l);
  if (args.command === "help" || args.flags.help) {
    print(HELP);
    return;
  }
  const deployment = loadDeployment(findDeployment(process.cwd(), args.flags.deployments as string | undefined));
  const chain = new WaybillStellar({ rpcUrl: deployment.rpcUrl, readSource: deployment.deployer });
  const json = Boolean(args.flags.json);
  switch (args.command) {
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
