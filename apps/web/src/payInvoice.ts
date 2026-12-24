import { ApiError, api } from "./api";
import { signPrepared } from "./signer";
import type { WalletRecord } from "./wallet";

/**
 * Pays an invoice from `payer`, in `pay` when it accepts several tokens: the passkey account of this browser, or the
 * account of a Stellar wallet extension. Both sign an exact amount; when a new
 * price lands while the payer is signing, that amount can be a few stroops
 * short. The payer is then asked once more, for the new amount, after
 * `onSignAgain` said why.
 */
export async function payInvoice(invoiceId: number, payer: string, wallet: WalletRecord | null, onSignAgain: () => void = () => undefined, pay?: string): ReturnType<typeof api.fundSubmit> {
  const attempt = async () => {
    const prep = await api.fundPrepare(invoiceId, payer, pay);
    return api.fundSubmit(invoiceId, await signPrepared(prep, wallet));
  };
  try {
    return await attempt();
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== "AmountTooLow") throw e;
    onSignAgain();
    return attempt();
  }
}
