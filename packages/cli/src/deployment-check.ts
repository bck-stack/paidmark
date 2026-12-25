import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Deployment } from "@paidmark/sdk";
import type { Print } from "./commands.js";

export interface WasmSource {
  getContractWasmByContractId(id: string): Promise<Uint8Array>;
  getContractWasmByHash(hash: string, format?: "hex"): Promise<Uint8Array>;
}

export interface WasmCheck {
  contract: string;
  recorded: string;
  onLedger: string;
  built: string | null;
  ok: boolean;
}

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const FILES = {
  fxGuard: "paidmark_fx_guard.wasm",
  accountFactory: "paidmark_account_factory.wasm",
  escrow: "paidmark_escrow.wasm",
  passkeyAccount: "paidmark_passkey_account.wasm",
  depositBox: "paidmark_deposit_box.wasm",
  income: "paidmark_income.wasm",
} as const;

/**
 * Downloads the code that runs on the ledger and hashes it here. With
 * `wasmDir`, the files of a local `stellar contract build` have to match too.
 */
export async function checkDeployment(server: WasmSource, d: Deployment, wasmDir?: string): Promise<WasmCheck[]> {
  return Promise.all(
    (Object.keys(FILES) as (keyof typeof FILES)[]).filter((name) => d.contracts[name]).map(async (name) => {
      const c = d.contracts[name] as { wasmHash: string; contractId?: string };
      const code = c.contractId ? await server.getContractWasmByContractId(c.contractId) : await server.getContractWasmByHash(c.wasmHash, "hex");
      const onLedger = sha256(code);
      const built = wasmDir ? sha256(readFileSync(join(wasmDir, FILES[name]))) : null;
      return { contract: FILES[name].replace(".wasm", "").replaceAll("_", "-"), recorded: c.wasmHash, onLedger, built, ok: onLedger === c.wasmHash && (built === null || built === onLedger) };
    }),
  );
}

/** Prints the result and returns whether every hash agrees. */
export async function cmdVerifyDeployment(server: WasmSource, d: Deployment, flags: Record<string, string | boolean>, print: Print): Promise<boolean> {
  const dir = typeof flags["wasm-dir"] === "string" ? flags["wasm-dir"] : undefined;
  const checks = await checkDeployment(server, d, dir);
  for (const c of checks) {
    print(`${c.ok ? "ok      " : "MISMATCH"} ${c.contract.padEnd(24)} ledger ${c.onLedger.slice(0, 16)}  recorded ${c.recorded.slice(0, 16)}${c.built ? `  built here ${c.built.slice(0, 16)}` : ""}`);
  }
  const ok = checks.every((c) => c.ok);
  print(ok ? `The code on ${d.network} is the code ${dir ? "built from this source" : "recorded in this repository"}.` : "The code on the ledger differs.");
  return ok;
}
