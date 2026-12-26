/**
 * Circle CCTP V2 helpers for paying a Paidmark invoice with USDC burned on
 * another chain (Ethereum Sepolia, Base Sepolia, Arbitrum Sepolia, ...).
 * Browser safe: no Node built-ins and no Stellar SDK.
 *
 * Stellar is CCTP domain 27. CCTP messages carry only 32-byte address
 * payloads without the strkey type, and Stellar's `TokenMessengerMinter`
 * always treats `mintRecipient` as a contract. Circle therefore requires
 * every burn to Stellar to set both `mintRecipient` and `destinationCaller`
 * to the `CctpForwarder` contract and to name the final recipient
 * (`forwardRecipient`, a `G...`, `M...` or `C...` strkey) in the hook data;
 * any other setting can leave the USDC permanently stuck.
 *
 * Paidmark forwards to the buyer's `C...` passkey account. The forwarder does
 * not accept a CAP-84 `W...` address, so the USDC lands in the passkey
 * account and one passkey tap then pays the invoice's `W...` address with
 * `deposit_for_invoice`.
 *
 * Source: https://developers.circle.com/cctp/references/stellar
 */
import { bytesToHex, hexToBytes, utf8 } from "./bytes.js";
import { decodeContractId, isAccountIdLocal, isContractIdLocal, isMuxedAccountLocal } from "./muxed-core.js";

export const CCTP_STELLAR_DOMAIN = 27;

/** Circle CCTP V2 contracts on Stellar Testnet (domain 27). */
export const CCTP_STELLAR_TESTNET = {
  domain: CCTP_STELLAR_DOMAIN,
  tokenMessengerMinter: "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP",
  messageTransmitter: "CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY",
  cctpForwarder: "CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ",
  attestationApi: "https://iris-api-sandbox.circle.com",
} as const;

export interface CctpSourceChain {
  /** CCTP domain. */
  domain: number;
  name: string;
  chainId: number;
  /** Circle's USDC on this testnet (6 decimals). */
  usdc: `0x${string}`;
  rpcUrl: string;
  explorer: string;
  gasSymbol: string;
}

/** Circle's TokenMessengerV2, at the same address on every EVM testnet. */
export const CCTP_EVM_TOKEN_MESSENGER = "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA" as const;

/** CCTP testnet source chains a payer can burn USDC on. */
export const CCTP_SOURCE_DOMAINS: CctpSourceChain[] = [
  { domain: 6, name: "Base Sepolia", chainId: 84532, usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", rpcUrl: "https://sepolia.base.org", explorer: "https://sepolia.basescan.org", gasSymbol: "ETH" },
  { domain: 0, name: "Ethereum Sepolia", chainId: 11155111, usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", rpcUrl: "https://ethereum-sepolia-rpc.publicnode.com", explorer: "https://sepolia.etherscan.io", gasSymbol: "ETH" },
  { domain: 3, name: "Arbitrum Sepolia", chainId: 421614, usdc: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d", rpcUrl: "https://sepolia-rollup.arbitrum.io/rpc", explorer: "https://sepolia.arbiscan.io", gasSymbol: "ETH" },
  { domain: 2, name: "OP Sepolia", chainId: 11155420, usdc: "0x5fd84259d66Cd46123540766Be93DFE6D43130D7", rpcUrl: "https://sepolia.optimism.io", explorer: "https://sepolia-optimism.etherscan.io", gasSymbol: "ETH" },
  { domain: 7, name: "Polygon PoS Amoy", chainId: 80002, usdc: "0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582", rpcUrl: "https://polygon-amoy-bor-rpc.publicnode.com", explorer: "https://amoy.polygonscan.com", gasSymbol: "POL" },
  { domain: 1, name: "Avalanche Fuji", chainId: 43113, usdc: "0x5425890298aed601595a70AB815c96711a31Bc65", rpcUrl: "https://api.avax-test.network/ext/bc/C/rpc", explorer: "https://testnet.snowtrace.io", gasSymbol: "AVAX" },
];

/** Minimum finality thresholds of CCTP V2 (`minFinalityThreshold`). */
export const CCTP_FINALITY = { fast: 1000, standard: 2000 } as const;

function hex32(bytes: Uint8Array): `0x${string}` {
  if (bytes.length !== 32) throw new Error("expected 32 bytes");
  return `0x${bytesToHex(bytes)}`;
}

/** A `C...` contract strkey as the 0x-prefixed bytes32 CCTP address payload. */
export function contractToBytes32Hex(contractId: string): `0x${string}` {
  if (!isContractIdLocal(contractId)) throw new Error(`not a C... contract address: ${contractId}`);
  return hex32(decodeContractId(contractId));
}

/** True for strkeys the CctpForwarder accepts as `forwardRecipient` (`G...`, `M...`, `C...`). */
export function isForwardRecipient(strkey: string): boolean {
  return isAccountIdLocal(strkey) || isMuxedAccountLocal(strkey) || isContractIdLocal(strkey);
}

/**
 * CctpForwarder hook data: 24 zero bytes (reserved), `u32` version 0,
 * `u32` byte length of the recipient strkey, then the strkey as UTF-8.
 */
export function buildCctpForwarderHookData(forwardRecipient: string): `0x${string}` {
  if (!isForwardRecipient(forwardRecipient)) {
    throw new Error(`forward recipient must be a G..., M... or C... strkey (a W... invoice address is not accepted): ${forwardRecipient}`);
  }
  const recipient = utf8(forwardRecipient);
  const out = new Uint8Array(32 + recipient.length);
  const view = new DataView(out.buffer);
  view.setUint32(24, 0);
  view.setUint32(28, recipient.length);
  out.set(recipient, 32);
  return `0x${bytesToHex(out)}`;
}

/** Reads `forwardRecipient` back out of CctpForwarder hook data, or null. */
export function parseCctpForwarderHookData(hookDataHex: string): string | null {
  const b = hexToBytes(hookDataHex.replace(/^0x/, ""));
  if (b.length < 32) return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.slice(0, 24).some((x) => x !== 0) || view.getUint32(24) !== 0) return null;
  const len = view.getUint32(28);
  if (len === 0 || 32 + len > b.length) return null;
  return new TextDecoder().decode(b.slice(32, 32 + len));
}

export interface CctpBurnToStellarParams {
  /** CCTP destination domain (27). */
  destinationDomain: number;
  /** bytes32 of the CctpForwarder (never the buyer's own address). */
  mintRecipient: `0x${string}`;
  /** bytes32 of the CctpForwarder, so only it can complete the mint. */
  destinationCaller: `0x${string}`;
  /** Hook data naming the buyer's `C...` passkey account as `forwardRecipient`. */
  hookData: `0x${string}`;
  /** The buyer's passkey account as raw bytes32 (for display; not a burn parameter). */
  forwardRecipientBytes32: `0x${string}` | null;
  forwardRecipient: string;
  cctpForwarder: string;
}

/**
 * Arguments for an EVM `depositForBurnWithHook` call that delivers USDC to
 * `forwardRecipient` (the buyer's `C...` passkey account) on Stellar.
 */
export function cctpBurnToStellarParams(
  forwardRecipient: string,
  forwarder: string = CCTP_STELLAR_TESTNET.cctpForwarder,
): CctpBurnToStellarParams {
  const fwd = contractToBytes32Hex(forwarder);
  return {
    destinationDomain: CCTP_STELLAR_DOMAIN,
    mintRecipient: fwd,
    destinationCaller: fwd,
    hookData: buildCctpForwarderHookData(forwardRecipient),
    forwardRecipientBytes32: isContractIdLocal(forwardRecipient) ? contractToBytes32Hex(forwardRecipient) : null,
    forwardRecipient,
    cctpForwarder: forwarder,
  };
}

const word = (v: bigint): string => {
  if (v < 0n || v >= 1n << 256n) throw new Error("value does not fit in 32 bytes");
  return v.toString(16).padStart(64, "0");
};

/** Calldata of `USDC.approve(TokenMessengerV2, amount)`. */
export function encodeUsdcApprove(amount6: bigint, spender: string = CCTP_EVM_TOKEN_MESSENGER): `0x${string}` {
  return `0x095ea7b3${word(BigInt(spender))}${word(amount6)}`;
}

/**
 * Calldata of `TokenMessengerV2.depositForBurnWithHook` for a burn that ends
 * in `forwardRecipient`'s account on Stellar.
 */
export function encodeBurnToStellar(p: { amount6: bigint; maxFee6: bigint; usdc: string; forwardRecipient: string; minFinalityThreshold?: number }): `0x${string}` {
  const b = cctpBurnToStellarParams(p.forwardRecipient);
  const hook = b.hookData.slice(2);
  return `0x779b432d${[
    word(p.amount6),
    word(BigInt(b.destinationDomain)),
    word(BigInt(b.mintRecipient)),
    word(BigInt(p.usdc)),
    word(BigInt(b.destinationCaller)),
    word(p.maxFee6),
    word(BigInt(p.minFinalityThreshold ?? CCTP_FINALITY.fast)),
    word(256n),
    word(BigInt(hook.length / 2)),
    hook.padEnd(Math.ceil(hook.length / 64) * 64, "0"),
  ].join("")}`;
}

/**
 * USDC (6 decimals) to burn so that at least `dueStroops` arrive on Stellar
 * after Circle's fast-transfer fee, and the highest fee the burn allows.
 */
export function cctpBurnAmounts(dueStroops: bigint, fastFeeBps: number): { amount6: bigint; maxFee6: bigint } {
  const due6 = (dueStroops + 9n) / 10n;
  // Circle quotes fractions of a basis point (for example 1.3); leave a fifth of headroom.
  const milliBps = BigInt(Math.ceil(fastFeeBps * 1200));
  const amount6 = (due6 * 10_000_000n) / (10_000_000n - milliBps) + 1n;
  return { amount6, maxFee6: (amount6 * milliBps) / 10_000_000n + 1n };
}

/** USDC amount: CCTP messages use 6 decimals, Stellar USDC uses 7 (the mint scales by 10). */
export function cctpAmountToStellarStroops(amount6: bigint | string): bigint {
  return BigInt(amount6) * 10n;
}

export interface CctpMessage {
  version: number;
  sourceDomain: number;
  destinationDomain: number;
  nonce: `0x${string}`;
  sender: `0x${string}`;
  recipient: `0x${string}`;
  destinationCaller: `0x${string}`;
  minFinalityThreshold: number;
  finalityThresholdExecuted: number;
  body: {
    version: number;
    burnToken: `0x${string}`;
    mintRecipient: `0x${string}`;
    /** 6-decimal USDC units. */
    amount: string;
    messageSender: `0x${string}`;
    maxFee: string;
    feeExecuted: string;
    expirationBlock: string;
    hookData: `0x${string}`;
    forwardRecipient: string | null;
  } | null;
}

const u256 = (b: Uint8Array, o: number): string => BigInt(`0x${bytesToHex(b.slice(o, o + 32)) || "0"}`).toString();

/**
 * Decodes a raw CCTP V2 message (`0x...` hex). Circle's API returns `null`
 * for every Stellar address field, so the raw bytes are parsed here.
 * Header: version, sourceDomain, destinationDomain (u32 each), nonce,
 * sender, recipient, destinationCaller (bytes32 each),
 * minFinalityThreshold, finalityThresholdExecuted (u32 each), body.
 * Burn body: version (u32), burnToken, mintRecipient, amount,
 * messageSender, maxFee, feeExecuted, expirationBlock (32 bytes each),
 * hookData.
 */
export function parseCctpMessage(messageHex: string): CctpMessage {
  const b = hexToBytes(messageHex.replace(/^0x/, ""));
  if (b.length < 148) throw new Error(`CCTP message is ${b.length} bytes, expected at least 148`);
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const at = (o: number) => hex32(b.slice(o, o + 32));
  const bodyBytes = b.slice(148);
  let body: CctpMessage["body"] = null;
  if (bodyBytes.length >= 228) {
    const bv = new DataView(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength);
    const hookData = `0x${bytesToHex(bodyBytes.slice(228))}` as `0x${string}`;
    body = {
      version: bv.getUint32(0),
      burnToken: hex32(bodyBytes.slice(4, 36)),
      mintRecipient: hex32(bodyBytes.slice(36, 68)),
      amount: u256(bodyBytes, 68),
      messageSender: hex32(bodyBytes.slice(100, 132)),
      maxFee: u256(bodyBytes, 132),
      feeExecuted: u256(bodyBytes, 164),
      expirationBlock: u256(bodyBytes, 196),
      hookData,
      forwardRecipient: hookData.length > 2 ? parseCctpForwarderHookData(hookData) : null,
    };
  }
  return {
    version: v.getUint32(0),
    sourceDomain: v.getUint32(4),
    destinationDomain: v.getUint32(8),
    nonce: at(12),
    sender: at(44),
    recipient: at(76),
    destinationCaller: at(108),
    minFinalityThreshold: v.getUint32(140),
    finalityThresholdExecuted: v.getUint32(144),
    body,
  };
}

/** Circle sandbox attestation lookup URL for a source burn transaction. */
export function cctpAttestationUrl(sourceDomain: number, txHash: string, base: string = CCTP_STELLAR_TESTNET.attestationApi): string {
  // Circle finds a Stellar transaction only by its bare hash, and one of an EVM chain only with 0x.
  const bare = txHash.replace(/^0x/, "");
  const hash = sourceDomain === CCTP_STELLAR_TESTNET.domain ? bare : `0x${bare}`;
  return `${base}/v2/messages/${sourceDomain}?transactionHash=${hash}`;
}

/** `MessageTransmitterV2`, at the same address on every EVM testnet. */
export const CCTP_EVM_MESSAGE_TRANSMITTER = "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275" as const;

/** Calldata of `receiveMessage(bytes message, bytes attestation)`, which mints a confirmed transfer on an EVM chain. */
export function encodeReceiveMessage(message: string, attestation: string): `0x${string}` {
  const bytes = (hex: string) => {
    if (!/^0x([0-9a-fA-F]{2})+$/.test(hex)) throw new Error("expected 0x hex bytes");
    const h = hex.slice(2);
    return word(BigInt(h.length / 2)) + h.padEnd(Math.ceil(h.length / 64) * 64, "0");
  };
  const first = bytes(message);
  return `0x57ecfd28${word(64n)}${word(BigInt(64 + first.length / 2))}${first}${bytes(attestation)}`;
}

/** 32 zero bytes, used as `destination_caller` when any address may relay the mint on EVM. */
export const CCTP_ZERO_BYTES32 = `0x${"00".repeat(32)}` as const;

const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const EVM_ZERO_ADDR = "0x0000000000000000000000000000000000000000";

/** True for a 20-byte `0x...` EVM address. */
export function isEvmAddress(addr: string): addr is `0x${string}` {
  return EVM_ADDR_RE.test(addr);
}

/**
 * Encodes an EVM address as a 32-byte CCTP `mint_recipient` (12 zero bytes +
 * 20 address bytes). Rejects malformed addresses and the zero address.
 */
export function evmAddressToBytes32Hex(addr: string): `0x${string}` {
  if (!isEvmAddress(addr)) throw new Error(`not a 20-byte 0x... EVM address: ${addr}`);
  if (addr.toLowerCase() === EVM_ZERO_ADDR) throw new Error("refusing to burn to the zero EVM address");
  return `0x${"00".repeat(12)}${addr.slice(2).toLowerCase()}` as `0x${string}`;
}

export interface CctpReturnToEvmParams {
  /** Stellar Testnet TokenMessengerMinter (`CDNG...RTHP`). */
  tokenMessengerMinter: string;
  /** Buyer's `C...` passkey account on Stellar (`caller` in `deposit_for_burn`). */
  caller: string;
  /** Stellar USDC amount in 7-decimal stroops. */
  amountStroops: bigint;
  /** Destination CCTP domain (e.g., 6 = Base Sepolia, 0 = Ethereum Sepolia). */
  destinationDomain: number;
  destinationChain: CctpSourceChain;
  /** Normalized 20-byte EVM recipient address (`0x...`). */
  evmRecipient: `0x${string}`;
  /** 32-byte left-padded EVM recipient passed to `deposit_for_burn`. */
  mintRecipientBytes32: `0x${string}`;
  /** 32 zero bytes so any relayer or the recipient's wallet may complete the mint on EVM. */
  destinationCallerBytes32: `0x${string}`;
  /** Stellar Testnet USDC SAC contract address (`burn_token`). */
  burnToken: string;
  /** Maximum CCTP fee in Stellar 7-decimal stroops (strictly below `amountStroops`). */
  maxFeeStroops: bigint;
  minFinalityThreshold: number;
}

/**
 * Builds and validates the exact 8 arguments for Stellar Testnet CCTP V2
 * `TokenMessengerMinter.deposit_for_burn` to return refunded or excess USDC
 * from the buyer's Stellar passkey account back to their EVM source chain.
 */
export function cctpReturnToEvmParams(input: {
  caller: string;
  destinationDomain: number;
  evmRecipient: string;
  amountStroops: bigint;
  burnToken: string;
  maxFeeStroops?: bigint;
  minFinalityThreshold?: number;
}): CctpReturnToEvmParams {
  if (!isContractIdLocal(input.caller) && !isAccountIdLocal(input.caller)) {
    throw new Error(`caller must be a Stellar C... or G... address: ${input.caller}`);
  }
  if (!isContractIdLocal(input.burnToken)) {
    throw new Error(`burnToken must be a C... SAC address: ${input.burnToken}`);
  }
  const chain = CCTP_SOURCE_DOMAINS.find((d) => d.domain === input.destinationDomain);
  if (!chain) {
    throw new Error(`unsupported CCTP Testnet destination domain: ${input.destinationDomain}`);
  }
  if (input.amountStroops <= 0n) {
    throw new Error("amountStroops must be positive");
  }
  const mintRecipientBytes32 = evmAddressToBytes32Hex(input.evmRecipient);
  // Circle takes no fee for a burn on Stellar: /v2/burn/USDC/fees/27/6 answers 0 for both speeds.
  const maxFeeStroops = input.maxFeeStroops ?? 0n;
  if (maxFeeStroops < 0n || maxFeeStroops >= input.amountStroops) {
    throw new Error("maxFeeStroops must be at least 0 and strictly less than amountStroops");
  }
  return {
    tokenMessengerMinter: CCTP_STELLAR_TESTNET.tokenMessengerMinter,
    caller: input.caller,
    amountStroops: input.amountStroops,
    destinationDomain: chain.domain,
    destinationChain: chain,
    evmRecipient: input.evmRecipient as `0x${string}`,
    mintRecipientBytes32,
    destinationCallerBytes32: CCTP_ZERO_BYTES32,
    burnToken: input.burnToken,
    maxFeeStroops,
    minFinalityThreshold: input.minFinalityThreshold ?? CCTP_FINALITY.fast,
  };
}
