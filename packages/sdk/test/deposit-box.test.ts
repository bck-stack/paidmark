import { createHash } from "node:crypto";
import { Address, Keypair, StrKey, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { deriveDepositBoxAddress } from "../src/deposit-box.js";

const ESCROW = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";
const PASSPHRASE = "Test SDF Network ; September 2015";

describe("deriveDepositBoxAddress", () => {
  it("rejects an invalid payer and changes with every input", async () => {
    const payer = Keypair.random().publicKey();
    const of = (p: Partial<Parameters<typeof deriveDepositBoxAddress>[0]>) =>
      deriveDepositBoxAddress({ escrowContractId: ESCROW, invoiceId: 1001, payer, networkPassphrase: PASSPHRASE, ...p });
    const all = await Promise.all([of({}), of({ invoiceId: 1002 }), of({ payer: Keypair.random().publicKey() }), of({ networkPassphrase: "other" }), of({ payer: ESCROW })]);
    expect(new Set(all).size).toBe(all.length);
    for (const a of all) expect(StrKey.isValidContract(a)).toBe(true);
    await expect(of({ payer: "GABC" })).rejects.toThrow();
  });

  it("matches the address computed from the Stellar SDK's own XDR types", async () => {
    for (const payer of [Keypair.random().publicKey(), ESCROW]) {
      const id = Buffer.alloc(8);
      id.writeBigUInt64BE(1234n);
      const salt = createHash("sha256").update(id).update(Buffer.from(nativeToScVal(Address.fromString(payer)).toXDR())).digest();
      const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
        new xdr.HashIdPreimageContractId({
          networkId: hash(Buffer.from(PASSPHRASE)) as never,
          contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
            new xdr.ContractIdPreimageFromAddress({ address: Address.fromString(ESCROW).toScAddress(), salt: salt as never }),
          ),
        }),
      );
      const expected = StrKey.encodeContract(hash(preimage.toXDR()) as never);
      expect(await deriveDepositBoxAddress({ escrowContractId: ESCROW, invoiceId: 1234, payer, networkPassphrase: PASSPHRASE })).toBe(expected);
    }
  });
});
