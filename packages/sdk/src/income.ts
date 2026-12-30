/**
 * The income proof outside the contract: the numbers `circuits/income.circom`
 * and `paidmark-income` agree on. Making the proof itself is snarkjs' work;
 * everything it takes and returns passes through here.
 */
import { poseidon1 } from "poseidon-lite/poseidon1";
import { poseidon2 } from "poseidon-lite/poseidon2";
import { poseidon3 } from "poseidon-lite/poseidon3";
import { sha256 } from "./bytes.js";

/** Order of the BN254 scalar field. */
export const FIELD = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;
/**
 * The secret of the demo studio's contractor, public on purpose: any visitor can
 * make a proof with it before having an income of their own here.
 */
export const DEMO_INCOME_SECRET = 20_261_225n;
/** Payments one proof can add up. */
export const INCOME_PAYMENTS = 32;
export const INCOME_DEPTH = 16;

export interface CountedPayment {
  usdE7: bigint;
  /** Unix seconds. */
  paidAt: bigint;
  /** Number the contract gave the paying account among the payers of this earner. */
  payer: number;
}

/** `get_opening` of the contract. */
export interface IncomeOpening {
  root: bigint;
  index: number;
  siblings: bigint[];
  /** Head of the chain before the first of `payments`. */
  start: bigint;
  payments: CountedPayment[];
}

export interface IncomeStatement {
  minUsdE7: bigint;
  /** Unix seconds. */
  since: bigint;
  /** At least this many different accounts paid. */
  minPayers: number;
  /** SHA-256 of the text that says who the proof is for. */
  purpose: Uint8Array;
}

const toField = (bytes: Uint8Array): bigint => BigInt(`0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`) % FIELD;

/** A random secret. Whoever knows it can prove the income behind it. */
export const newIncomeSecret = (): bigint => toField(crypto.getRandomValues(new Uint8Array(32)));
/** What the contract sees of a secret. */
export const incomeOwner = (secret: bigint): bigint => poseidon1([secret]);
export const chainHead = (before: bigint, p: CountedPayment): bigint => poseidon3([before, p.usdE7, p.paidAt + (BigInt(p.payer) << 34n)]);
export const incomeLeaf = (owner: bigint, head: bigint): bigint => poseidon2([owner, head]);
export const incomeNode = (left: bigint, right: bigint): bigint => poseidon2([left, right]);
export const purposeHash = (text: string): Promise<Uint8Array> => sha256(new TextEncoder().encode(text.trim()));

/** Whether a statement was proven for this purpose. The proof sees a hash only as a field element, so that is what counts. */
export const samePurpose = (a: Uint8Array, b: Uint8Array): boolean => toField(a) === toField(b);

/** What the payments since a date add up to. */
export const incomeSince = (payments: CountedPayment[], since: bigint): bigint =>
  payments.filter((p) => p.paidAt >= since).reduce((sum, p) => sum + p.usdE7, 0n);

/** How many different accounts these payments come from. */
export const payersSince = (payments: CountedPayment[], since: bigint): number => new Set(payments.filter((p) => p.paidAt >= since).map((p) => p.payer)).size;

/** The same for the same statement of the same earner. The contract keeps one record per nullifier. */
export const incomeNullifier = (secret: bigint, s: IncomeStatement): bigint => poseidon3([secret, s.minUsdE7 + (s.since << 64n) + (BigInt(s.minPayers) << 98n), toField(s.purpose)]);

/** The inputs of the circuit. Refuses what the circuit would refuse, with a reason. */
export function incomeInputs(secret: bigint, opening: IncomeOpening, statement: IncomeStatement): Record<string, string | string[]> {
  const { payments, siblings } = opening;
  if (payments.length === 0 || payments.length > INCOME_PAYMENTS) throw new Error(`a proof covers 1 to ${INCOME_PAYMENTS} payments`);
  if (siblings.length !== INCOME_DEPTH) throw new Error("the contract's tree has another depth");
  if (statement.minUsdE7 <= 0n) throw new Error("the amount must be more than zero");
  if (incomeSince(payments, statement.since) < statement.minUsdE7) throw new Error("the counted payments since that date are less than this amount");
  if (!Number.isInteger(statement.minPayers) || statement.minPayers < 1) throw new Error("the number of payers must be at least one");
  if (payersSince(payments, statement.since) < statement.minPayers) throw new Error("fewer different accounts paid since that date");
  const seen = new Set<number>();
  const fresh = payments.map((p) => (p.paidAt >= statement.since && !seen.has(p.payer) && seen.add(p.payer) ? 1n : 0n));
  const pad = <T>(list: T[], fill: T): T[] => [...list, ...Array<T>(INCOME_PAYMENTS - list.length).fill(fill)];
  const text = (list: bigint[]): string[] => list.map(String);
  return {
    root: String(opening.root),
    minUsd: String(statement.minUsdE7),
    since: String(statement.since),
    minPayers: String(statement.minPayers),
    purpose: String(toField(statement.purpose)),
    nullifier: String(incomeNullifier(secret, statement)),
    secret: String(secret),
    start: String(opening.start),
    used: text(pad(payments.map(() => 1n), 0n)),
    counted: text(pad(payments.map((p) => (p.paidAt >= statement.since ? 1n : 0n)), 0n)),
    usd: text(pad(payments.map((p) => p.usdE7), 0n)),
    paidAt: text(pad(payments.map((p) => p.paidAt), 0n)),
    payer: text(pad(payments.map((p) => BigInt(p.payer)), 0n)),
    fresh: text(pad(fresh, 0n)),
    siblings: text(siblings),
    right: text(siblings.map((_, level) => BigInt((opening.index >> level) & 1))),
  };
}

/** The proof object of snarkjs. */
export interface Groth16Proof {
  pi_a: string[];
  pi_b: string[][];
  pi_c: string[];
}

const word = (v: string | undefined): string => {
  if (v === undefined || !/^\d+$/.test(v)) throw new Error("not a proof");
  return BigInt(v).toString(16).padStart(64, "0");
};

/** A proof in the byte order the ledger reads: imaginary part first. Hex. */
export function encodeProof(p: Groth16Proof): { a: string; b: string; c: string } {
  return {
    a: word(p.pi_a[0]) + word(p.pi_a[1]),
    b: word(p.pi_b[0]?.[1]) + word(p.pi_b[0]?.[0]) + word(p.pi_b[1]?.[1]) + word(p.pi_b[1]?.[0]),
    c: word(p.pi_c[0]) + word(p.pi_c[1]),
  };
}
