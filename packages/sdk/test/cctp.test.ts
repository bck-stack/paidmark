import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";
import {
  CCTP_STELLAR_TESTNET,
  CCTP_ZERO_BYTES32,
  buildCctpForwarderHookData,
  cctpAmountToStellarStroops,
  cctpAttestationUrl,
  cctpBurnAmounts,
  cctpBurnToStellarParams,
  cctpReturnToEvmParams,
  encodeReceiveMessage,
  contractToBytes32Hex,
  encodeBurnToStellar,
  encodeUsdcApprove,
  evmAddressToBytes32Hex,
  isEvmAddress,
  parseCctpForwarderHookData,
  parseCctpMessage,
} from "../src/index.js";

const PASSKEY = "CCGWFF2CXTUDZVD6ZKMB4AIQI2A5MWMQ2SV7W3OXMVTSY57XH7RB5JRF";
const W = "WCF27YO247KCHH3NYWGF6MBRJU46Q7GR2ZEWUFYSRTLJXW4EOOMHOAAAAAAAAAAD6BK5W";

describe("Circle CCTP to a Stellar passkey account", () => {
  it("encodes a C... address as its exact 32-byte payload", () => {
    const hex = contractToBytes32Hex(PASSKEY);
    expect(hex).toBe(`0x${Buffer.from(StrKey.decodeContract(PASSKEY)).toString("hex")}`);
    expect(hex).toHaveLength(66);
    expect(() => contractToBytes32Hex("GBS4CXNTZZC2IUN64LUMTPNZMUDAQBCA3ETK5NATSYVMV4YZYTUIXA2M")).toThrow(/C\.\.\./);
  });

  it("builds CctpForwarder hook data exactly like Circle's reference layout", () => {
    const hook = buildCctpForwarderHookData(PASSKEY);
    const b = Buffer.from(hook.slice(2), "hex");
    expect(b.subarray(0, 24).every((x) => x === 0)).toBe(true);
    expect(b.readUInt32BE(24)).toBe(0);
    expect(b.readUInt32BE(28)).toBe(56);
    expect(b.subarray(32).toString("utf8")).toBe(PASSKEY);
    expect(parseCctpForwarderHookData(hook)).toBe(PASSKEY);
    // The forwarder does not accept a CAP-84 W... address.
    expect(() => buildCctpForwarderHookData(W)).toThrow(/W\.\.\./);
  });

  it("routes the burn through the forwarder: mintRecipient and destinationCaller are the CctpForwarder", () => {
    const p = cctpBurnToStellarParams(PASSKEY);
    const fwd = contractToBytes32Hex(CCTP_STELLAR_TESTNET.cctpForwarder);
    expect(p).toMatchObject({ destinationDomain: 27, mintRecipient: fwd, destinationCaller: fwd, forwardRecipient: PASSKEY });
    expect(p.forwardRecipientBytes32).toBe(contractToBytes32Hex(PASSKEY));
    expect(cctpAmountToStellarStroops("123456")).toBe(1_234_560n);
    expect(cctpAttestationUrl(6, "ab".repeat(32))).toBe(`https://iris-api-sandbox.circle.com/v2/messages/6?transactionHash=0x${"ab".repeat(32)}`);
    // Circle answers "Message not found" for a Stellar hash with 0x.
    expect(cctpAttestationUrl(27, `0x${"ab".repeat(32)}`)).toBe(`https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=${"ab".repeat(32)}`);
    const [message, attestation] = [`0x${"11".repeat(40)}`, `0x${"22".repeat(3)}`];
    const word = (n: number) => n.toString(16).padStart(64, "0");
    expect(encodeReceiveMessage(message, attestation)).toBe(`0x57ecfd28${word(64)}${word(160)}${word(40)}${"11".repeat(40).padEnd(128, "0")}${word(3)}${"22".repeat(3).padEnd(64, "0")}`);
    expect(() => encodeReceiveMessage("0x", attestation)).toThrow(/hex bytes/);
  });

  it("encodes the wallet calls exactly like ethers does", () => {
    // Vectors from ethers.Interface.encodeFunctionData for the same arguments.
    const burn = encodeBurnToStellar({
      amount6: 1_000_391n,
      maxFee6: 157n,
      usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      forwardRecipient: "CB6YPYFNLSQLRHI2TRVFTCJYCGT4NHRJ5NXMIYQ562Q4SQEGJPBVTE7Z",
    });
    expect(burn).toHaveLength(778);
    expect(createHash("sha256").update(Buffer.from(burn.slice(2), "hex")).digest("hex")).toBe("3d9aa48540eb57d7d1f5b6231f01b36312c9f64b095c6ef2025ba7a15d6838a0");
    expect(encodeUsdcApprove(1_000_391n)).toBe(`0x095ea7b30000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa${(1_000_391).toString(16).padStart(64, "0")}`);
  });

  it("burns enough to cover the amount due after Circle's fee", () => {
    for (const [due, bps] of [[10_000_000n, 1.3], [230_000_001n, 1], [1n, 14], [5_000_000_000n, 0]] as const) {
      const { amount6, maxFee6 } = cctpBurnAmounts(due, bps);
      const circleFee6 = BigInt(Math.ceil((Number(amount6) * bps) / 10_000));
      expect(circleFee6).toBeLessThanOrEqual(maxFee6);
      expect(cctpAmountToStellarStroops(amount6 - circleFee6)).toBeGreaterThanOrEqual(due);
    }
  });

  it("parses a CCTP V2 burn message with Stellar address fields", () => {
    const fwd = Buffer.from(StrKey.decodeContract(CCTP_STELLAR_TESTNET.cctpForwarder));
    const u32 = (n: number) => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(n);
      return b;
    };
    const u256 = (n: bigint) => Buffer.from(n.toString(16).padStart(64, "0"), "hex");
    const hook = Buffer.from(buildCctpForwarderHookData(PASSKEY).slice(2), "hex");
    const body = Buffer.concat([u32(1), Buffer.alloc(32, 7), fwd, u256(5_000_000n), Buffer.alloc(32, 9), u256(500n), u256(100n), u256(0n), hook]);
    const msg = Buffer.concat([u32(1), u32(6), u32(27), Buffer.alloc(32, 1), Buffer.alloc(32, 2), Buffer.alloc(32, 3), fwd, u32(1000), u32(2000), body]);
    const m = parseCctpMessage(`0x${msg.toString("hex")}`);
    expect(m).toMatchObject({ version: 1, sourceDomain: 6, destinationDomain: 27, minFinalityThreshold: 1000, finalityThresholdExecuted: 2000 });
    expect(m.destinationCaller).toBe(contractToBytes32Hex(CCTP_STELLAR_TESTNET.cctpForwarder));
    expect(m.body).toMatchObject({ amount: "5000000", maxFee: "500", feeExecuted: "100", forwardRecipient: PASSKEY });
    expect(m.body?.mintRecipient).toBe(contractToBytes32Hex(CCTP_STELLAR_TESTNET.cctpForwarder));
    expect(() => parseCctpMessage("0x00")).toThrow(/148/);
  });

  it("validates and builds Stellar -> EVM CCTP V2 return burn parameters and rejects bad or zero addresses", () => {
    const evm = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
    expect(isEvmAddress(evm)).toBe(true);
    expect(isEvmAddress("0x1234")).toBe(false);
    expect(evmAddressToBytes32Hex(evm)).toBe(`0x${"00".repeat(12)}${evm.slice(2).toLowerCase()}`);
    expect(() => evmAddressToBytes32Hex("0x0000000000000000000000000000000000000000")).toThrow(/zero EVM address/);
    expect(() => evmAddressToBytes32Hex("not-an-address")).toThrow(/20-byte/);

    const usdcSac = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
    const ret = cctpReturnToEvmParams({
      caller: PASSKEY,
      destinationDomain: 6,
      evmRecipient: evm,
      amountStroops: 15_000_000n,
      burnToken: usdcSac,
    });
    expect(ret.tokenMessengerMinter).toBe(CCTP_STELLAR_TESTNET.tokenMessengerMinter);
    expect(ret.destinationChain.name).toBe("Base Sepolia");
    expect(ret.destinationCallerBytes32).toBe(CCTP_ZERO_BYTES32);
    expect(ret.mintRecipientBytes32).toBe(evmAddressToBytes32Hex(evm));
    expect(ret.maxFeeStroops).toBe(0n);

    expect(() => cctpReturnToEvmParams({ caller: PASSKEY, destinationDomain: 99, evmRecipient: evm, amountStroops: 10_000_000n, burnToken: usdcSac })).toThrow(/unsupported/);
    expect(() => cctpReturnToEvmParams({ caller: PASSKEY, destinationDomain: 6, evmRecipient: evm, amountStroops: 0n, burnToken: usdcSac })).toThrow(/positive/);
    expect(() => cctpReturnToEvmParams({ caller: PASSKEY, destinationDomain: 6, evmRecipient: evm, amountStroops: 10_000n, maxFeeStroops: 10_000n, burnToken: usdcSac })).toThrow(/strictly less/);
  });
});
