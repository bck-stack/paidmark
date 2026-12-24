import type { AppState } from "./api";

/** Display names of the deployment's well-known accounts and the demo studio's, plus the user's own passkey. */
export function accountNames(state: Pick<AppState, "deployment" | "demoStudio"> | null | undefined, ownAccount?: string | null): Record<string, string> {
  if (!state) return {};
  const { accounts } = state.deployment;
  const names: Record<string, string> = {
    [accounts.contractorPasskeyAccount]: "Contractor",
    [accounts.taxVault]: "Tax Vault",
    [accounts.studioOps]: "Studio Ops",
    [accounts.externalPayer]: "Contractor wallet",
  };
  if (accounts.studioSellerPasskeyAccount) names[accounts.studioSellerPasskeyAccount] = "Studio passkey";
  names[state.demoStudio.contractor] = "Contractor";
  names[state.demoStudio.taxVault] = "Tax Vault";
  names[state.demoStudio.studioOps] = "Studio Ops";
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
