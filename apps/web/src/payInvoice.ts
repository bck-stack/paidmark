import { hexToBytes, sigDataToJson } from "@waybill/sdk/browser";
import { ApiError, api } from "./api";
import { signChallenge, type WalletRecord } from "./wallet";

/**
 * Pays an invoice from the passkey account of this browser. A passkey signs an
 * exact amount; when a new price lands while the payer is signing, that amount
 * can be a few stroops short. The payer is then asked once more, for the new amount.
 */
export async function payInvoiceWithPasskey(invoiceId: number, wallet: WalletRecord): ReturnType<typeof api.fundSubmit> {
  const attempt = async () => {
    const prep = await api.fundPrepare(invoiceId, wallet.meta.accountAddress);
    const sig = await signChallenge(wallet, hexToBytes(prep.challengeHex32));
    return api.fundSubmit(invoiceId, { requestId: prep.requestId, ...sigDataToJson(sig) });
  };
  try {
    return await attempt();
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== "AmountTooLow") throw e;
    return attempt();
  }
}
