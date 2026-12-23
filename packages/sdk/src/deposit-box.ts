/**
 * Address of an invoice's deposit box, computed without a server or an RPC
 * node. The escrow deploys the box with the salt
 * `sha256(invoice id as 8 big-endian bytes || XDR of the payer address ScVal)`,
 * so the address commits to the invoice and to the payer: money sent to it can
 * only fund that invoice or go back to that payer. Browser safe.
 */
import { concatBytes, sha256, utf8 } from "./bytes.js";
import { decodeAccountId, decodeContractId, encodeContractId, invoiceIdBytes, isAccountIdLocal } from "./muxed-core.js";

const SCV_ADDRESS = [0, 0, 0, 18];
const SC_ADDRESS_ACCOUNT = [0, 0, 0, 0, 0, 0, 0, 0]; // ScAddress account, then the ed25519 key type
const SC_ADDRESS_CONTRACT = [0, 0, 0, 1];
const ENVELOPE_TYPE_CONTRACT_ID = [0, 0, 0, 8];
const CONTRACT_ID_PREIMAGE_FROM_ADDRESS = [0, 0, 0, 0];

export async function deriveDepositBoxAddress(p: {
  escrowContractId: string;
  invoiceId: string | number | bigint;
  /** `G...` or `C...` account that pays and receives any refund. */
  payer: string;
  networkPassphrase: string;
}): Promise<string> {
  const payer = isAccountIdLocal(p.payer)
    ? concatBytes(Uint8Array.from(SC_ADDRESS_ACCOUNT), decodeAccountId(p.payer))
    : concatBytes(Uint8Array.from(SC_ADDRESS_CONTRACT), decodeContractId(p.payer));
  const salt = await sha256(concatBytes(invoiceIdBytes(p.invoiceId), Uint8Array.from(SCV_ADDRESS), payer));
  return encodeContractId(
    await sha256(
      concatBytes(
        Uint8Array.from(ENVELOPE_TYPE_CONTRACT_ID),
        await sha256(utf8(p.networkPassphrase)),
        Uint8Array.from(CONTRACT_ID_PREIMAGE_FROM_ADDRESS),
        Uint8Array.from(SC_ADDRESS_CONTRACT),
        decodeContractId(p.escrowContractId),
        salt,
      ),
    ),
  );
}
