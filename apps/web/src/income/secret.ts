import { FIELD, newIncomeSecret } from "@paidmark/sdk/income";
import { inStore } from "../browserDb";

/** The income secret of an account stays in this browser and in the file its owner saves. */
const slot = (account: string) => `income:${account}`;

export async function loadIncomeSecret(account: string): Promise<bigint | null> {
  const kept = (await inStore("wallet", "readonly", (s) => s.get(slot(account)))) as string | undefined;
  return kept === undefined ? null : BigInt(kept);
}

export const keepIncomeSecret = (account: string, secret: bigint): Promise<unknown> => inStore("wallet", "readwrite", (s) => s.put(String(secret), slot(account)));

export async function ensureIncomeSecret(account: string): Promise<bigint> {
  const known = await loadIncomeSecret(account);
  if (known !== null) return known;
  const secret = newIncomeSecret();
  await keepIncomeSecret(account, secret);
  return secret;
}

export const secretFileText = (account: string, secret: bigint): string =>
  `${JSON.stringify({ note: "Keep this file private. Whoever has it can prove this income as their own.", kind: "paidmark-income", version: 1, account, secret: String(secret) }, null, 2)}\n`;

/** Reads a saved secret for this account and says in plain words what is wrong with the file. */
export function parseSecretFile(text: string, account: string): bigint {
  let j: { kind?: unknown; account?: unknown; secret?: unknown };
  try {
    j = JSON.parse(text) as typeof j;
  } catch {
    throw new Error("This is not a Paidmark income file.");
  }
  if (!j || j.kind !== "paidmark-income" || typeof j.secret !== "string" || !/^\d{1,77}$/.test(j.secret) || BigInt(j.secret) >= FIELD) throw new Error("This is not a Paidmark income file.");
  if (j.account !== account) throw new Error("This file belongs to another account.");
  return BigInt(j.secret);
}
