/**
 * Browser-safe constants and validation for `paidmark-batch`, the stateless
 * contract that creates up to `PAIDMARK_BATCH_MAX_ROWS` invoices in a single
 * Soroban transaction under one passkey signature.
 */

export const PAIDMARK_BATCH_MAX_ROWS = 25;

export interface BatchBudgetMeasurement {
  readonly rows: number;
  readonly cpuInstructions: number;
  readonly cpuPercent: number;
  readonly memoryBytes: number;
  readonly memoryPercent: number;
  readonly writeEntries: number;
  readonly writeLimit: number;
  readonly authXdrBytes: number;
  readonly authXdrPercent: number;
}

/**
 * Measured in `contracts/paidmark-batch/src/test.rs`
 * (`measure_max_rows_budget_for_one_soroban_transaction`) with a real
 * passkey account signing the nested `paidmark-escrow.create_invoice` calls.
 */
export const PAIDMARK_BATCH_BUDGET: readonly BatchBudgetMeasurement[] = [
  { rows: 1, cpuInstructions: 4_007_183, cpuPercent: 4.0, memoryBytes: 453_122, memoryPercent: 1.1, writeEntries: 3, writeLimit: 40, authXdrBytes: 2_236, authXdrPercent: 3.1 },
  { rows: 5, cpuInstructions: 6_913_675, cpuPercent: 6.9, memoryBytes: 1_530_438, memoryPercent: 3.6, writeEntries: 7, writeLimit: 40, authXdrBytes: 8_940, authXdrPercent: 12.5 },
  { rows: 10, cpuInstructions: 10_774_155, cpuPercent: 10.8, memoryBytes: 2_919_968, memoryPercent: 7.0, writeEntries: 12, writeLimit: 40, authXdrBytes: 17_320, authXdrPercent: 24.2 },
  { rows: 20, cpuInstructions: 19_294_042, cpuPercent: 19.3, memoryBytes: 5_842_008, memoryPercent: 13.9, writeEntries: 22, writeLimit: 40, authXdrBytes: 34_080, authXdrPercent: 47.5 },
  { rows: 25, cpuInstructions: 23_948_883, cpuPercent: 23.9, memoryBytes: 7_374_503, memoryPercent: 17.6, writeEntries: 27, writeLimit: 40, authXdrBytes: 42_460, authXdrPercent: 59.2 },
] as const;

export interface BatchMilestoneSpec {
  label: string;
  bps: number;
}

export interface BatchSplitRule {
  recipient: string;
  bps: number;
}

export interface BatchDisputeTerms {
  arbiter?: string | null;
  decisionSecs: number;
  undecidedBps: number;
}

export interface BatchDateTerms {
  earlyUntil: number;
  earlyBps: number;
  dueTs: number;
  lateBps: number;
}

export interface BatchRowInput {
  payer?: string | null;
  reference: string;
  invoiceCurrency: string;
  invoiceAmountE7: bigint;
  payToken: string;
  paySymbol: string;
  alsoAccepts?: string[];
  maxSlippageBps: number;
  expiryTs: number;
  milestones: BatchMilestoneSpec[];
  splits: BatchSplitRule[];
  terms?: BatchDisputeTerms;
  dates?: BatchDateTerms;
  documentHashHex?: string | null;
}

const STELLAR_ADDR_RE = /^[GC][A-Z2-7]{55}$/;
const HEX_32_RE = /^[0-9a-fA-F]{64}$/;

/**
 * Validates rows before building a `paidmark-batch.create_batch` call.
 * Returns an array of error strings; empty means valid.
 */
export function validateBatchRows(rows: readonly BatchRowInput[]): string[] {
  const errors: string[] = [];
  if (rows.length === 0) {
    return ["batch must contain at least 1 row"];
  }
  if (rows.length > PAIDMARK_BATCH_MAX_ROWS) {
    errors.push(`batch has ${rows.length} rows; max per transaction is ${PAIDMARK_BATCH_MAX_ROWS}`);
  }
  for (const [i, r] of rows.entries()) {
    const prefix = `row ${i + 1}`;
    if (!r.reference || r.reference.trim().length === 0 || r.reference.length > 64) {
      errors.push(`${prefix}: reference must be 1 to 64 characters`);
    }
    if (r.invoiceAmountE7 <= 0n) {
      errors.push(`${prefix}: invoiceAmountE7 must be positive`);
    }
    if (!STELLAR_ADDR_RE.test(r.payToken)) {
      errors.push(`${prefix}: payToken must be a Stellar address`);
    }
    if (r.payer && !STELLAR_ADDR_RE.test(r.payer)) {
      errors.push(`${prefix}: payer must be a Stellar address`);
    }
    if (r.milestones.length === 0 || r.milestones.length > 5) {
      errors.push(`${prefix}: milestones must contain 1 to 5 entries`);
    } else {
      const mSum = r.milestones.reduce((s, m) => s + m.bps, 0);
      if (mSum !== 10_000) {
        errors.push(`${prefix}: milestone bps must sum to 10000 (got ${mSum})`);
      }
    }
    if (r.splits.length === 0 || r.splits.length > 5) {
      errors.push(`${prefix}: splits must contain 1 to 5 entries`);
    } else {
      const sSum = r.splits.reduce((s, sp) => s + sp.bps, 0);
      if (sSum !== 10_000) {
        errors.push(`${prefix}: split bps must sum to 10000 (got ${sSum})`);
      }
      for (const sp of r.splits) {
        if (!STELLAR_ADDR_RE.test(sp.recipient)) {
          errors.push(`${prefix}: split recipient must be a Stellar address`);
        }
      }
    }
    if (r.documentHashHex && !HEX_32_RE.test(r.documentHashHex)) {
      errors.push(`${prefix}: documentHashHex must be 64 hex characters`);
    }
  }
  return errors;
}
