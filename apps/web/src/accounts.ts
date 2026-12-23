import type { AppState } from "./api";

type Accounts = AppState["deployment"]["accounts"];

/**
 * Tax vault and studio ops recipients for a settlement asset. A USDC SAC
 * transfer to a classic `G...` account needs a USDC trustline, so USDC
 * invoices use the USDC-capable vaults when the deployment records them.
 */
export function splitVaults(accounts: Accounts, pay: string): { taxVault: string; studioOps: string } {
  const usdc = pay === "USDC";
  return {
    taxVault: (usdc && accounts.usdcTaxVault) || accounts.taxVault,
    studioOps: (usdc && accounts.usdcStudioOps) || accounts.studioOps,
  };
}

/** Display names of the deployment's well-known accounts, plus the user's own passkey. */
export function accountNames(accounts: Accounts | undefined, ownAccount?: string | null): Record<string, string> {
  if (!accounts) return {};
  const names: Record<string, string> = {
    [accounts.contractorPasskeyAccount]: "Contractor",
    [accounts.taxVault]: "Tax Vault",
    [accounts.studioOps]: "Studio Ops",
    [accounts.externalPayer]: "Contractor wallet",
  };
  if (accounts.usdcTaxVault) names[accounts.usdcTaxVault] = "Tax Vault (USDC)";
  if (accounts.usdcStudioOps) names[accounts.usdcStudioOps] = "Studio Ops (USDC)";
  if (accounts.studioSellerPasskeyAccount) names[accounts.studioSellerPasskeyAccount] = "Studio passkey";
  if (ownAccount) names[ownAccount] = "My passkey";
  return names;
}

export type SellerKind = "own-passkey" | "passkey" | "relayer" | "wallet";

/**
 * Who issued an invoice on-chain (`invoice.creator`): the user's own passkey
 * smart account, another passkey account, the demo relayer (zero-setup quick
 * demo, cancelled with an HMAC cancel code), or a classic wallet.
 */
export function sellerIdentity(creator: string, opts: { apiCreator?: string | null; ownAccount?: string | null }): { kind: SellerKind; label: string } {
  if (opts.ownAccount && creator === opts.ownAccount) return { kind: "own-passkey", label: "Your passkey smart account" };
  if (opts.apiCreator && creator === opts.apiCreator) return { kind: "relayer", label: "Demo relayer (quick demo)" };
  if (creator.startsWith("C")) return { kind: "passkey", label: "Passkey smart account" };
  return { kind: "wallet", label: "Stellar wallet" };
}
