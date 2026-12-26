/**
 * Node / Stellar SDK XDR argument builders for `paidmark-batch.create_batch`.
 */
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { hexToBytes } from "./bytes.js";
import { validateBatchRows, type BatchRowInput } from "./batch.js";

function optAddress(addr?: string | null): xdr.ScVal {
  return addr ? new Address(addr).toScVal() : xdr.ScVal.scvVoid();
}

function optBytes32(hex?: string | null): xdr.ScVal {
  return hex ? xdr.ScVal.scvBytes(Buffer.from(hexToBytes(hex))) : xdr.ScVal.scvVoid();
}

function encodeMap(entries: Array<[string, xdr.ScVal]>): xdr.ScVal {
  // Soroban struct maps must be sorted lexicographically by symbol key.
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return xdr.ScVal.scvMap(
    entries.map(([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v })),
  );
}

/** Encodes one `BatchInvoiceInput` struct matching `contracts/paidmark-batch/src/lib.rs`. */
export function encodeBatchRowScVal(row: BatchRowInput): xdr.ScVal {
  const terms = row.terms ?? { arbiter: null, decisionSecs: 0, undecidedBps: 5000 };
  const dates = row.dates ?? { earlyUntil: 0, earlyBps: 0, dueTs: 0, lateBps: 0 };

  const milestonesVal = xdr.ScVal.scvVec(
    row.milestones.map((m) =>
      encodeMap([
        ["bps", nativeToScVal(m.bps, { type: "u32" })],
        ["label", xdr.ScVal.scvString(m.label)],
      ]),
    ),
  );
  const splitsVal = xdr.ScVal.scvVec(
    row.splits.map((s) =>
      encodeMap([
        ["bps", nativeToScVal(s.bps, { type: "u32" })],
        ["recipient", new Address(s.recipient).toScVal()],
      ]),
    ),
  );
  const termsVal = encodeMap([
    ["arbiter", optAddress(terms.arbiter)],
    ["decision_secs", nativeToScVal(BigInt(terms.decisionSecs), { type: "u64" })],
    ["undecided_bps", nativeToScVal(terms.undecidedBps, { type: "u32" })],
  ]);
  const datesVal = encodeMap([
    ["due_ts", nativeToScVal(BigInt(dates.dueTs), { type: "u64" })],
    ["early_bps", nativeToScVal(dates.earlyBps, { type: "u32" })],
    ["early_until", nativeToScVal(BigInt(dates.earlyUntil), { type: "u64" })],
    ["late_bps", nativeToScVal(dates.lateBps, { type: "u32" })],
  ]);

  return encodeMap([
    ["also_accepts", xdr.ScVal.scvVec((row.alsoAccepts ?? []).map((s) => xdr.ScVal.scvSymbol(s)))],
    ["dates", datesVal],
    ["document", optBytes32(row.documentHashHex)],
    ["expiry_ts", nativeToScVal(BigInt(row.expiryTs), { type: "u64" })],
    ["invoice_amount_e7", nativeToScVal(row.invoiceAmountE7, { type: "i128" })],
    ["invoice_currency", xdr.ScVal.scvSymbol(row.invoiceCurrency)],
    ["max_slippage_bps", nativeToScVal(row.maxSlippageBps, { type: "u32" })],
    ["milestones", milestonesVal],
    ["pay_symbol", xdr.ScVal.scvSymbol(row.paySymbol)],
    ["pay_token", new Address(row.payToken).toScVal()],
    ["payer", optAddress(row.payer)],
    ["reference", xdr.ScVal.scvString(row.reference)],
    ["splits", splitsVal],
    ["terms", termsVal],
  ]);
}

/**
 * Builds the `[escrow, creator, rows]` ScVal argument vector for
 * `paidmark-batch.create_batch`. Throws if `validateBatchRows` fails.
 */
export function buildCreateBatchArgs(
  escrowAddress: string,
  creatorAddress: string,
  rows: readonly BatchRowInput[],
): xdr.ScVal[] {
  const errors = validateBatchRows(rows);
  if (errors.length > 0) {
    throw new Error(`Invalid batch rows: ${errors.join("; ")}`);
  }
  return [
    new Address(escrowAddress).toScVal(),
    new Address(creatorAddress).toScVal(),
    xdr.ScVal.scvVec(rows.map(encodeBatchRowScVal)),
  ];
}
