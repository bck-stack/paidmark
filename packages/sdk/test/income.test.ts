import { describe, expect, it } from "vitest";
import { FIELD, INCOME_DEPTH, INCOME_PAYMENTS, bytesToHex, chainHead, encodeProof, incomeInputs, incomeNullifier, incomeOwner, incomeSince, newIncomeSecret, payersSince, purposeHash, type IncomeOpening } from "../src/index.js";

const pay = (usd: number, paidAt: number, payer = 1) => ({ usdE7: BigInt(usd) * 10_000_000n, paidAt: BigInt(paidAt), payer });
const opening = (over: Partial<IncomeOpening> = {}): IncomeOpening => ({ root: 5n, index: 6, siblings: Array<bigint>(INCOME_DEPTH).fill(9n), start: 0n, payments: [pay(10, 100), pay(20, 200), pay(30, 300, 2)], ...over });
const claim = (usd: number, since: number, minPayers = 1) => ({ minUsdE7: BigInt(usd) * 10_000_000n, since: BigInt(since), minPayers, purpose: new Uint8Array(32).fill(255) });

describe("the inputs of an income proof", () => {
  it("count a payment from the first second of the period on", () => {
    expect(incomeSince(opening().payments, 200n)).toBe(500_000_000n);
    expect(incomeSince(opening().payments, 201n)).toBe(300_000_000n);
  });

  it("name every payment, but count only those of the period", () => {
    const i = incomeInputs(7n, opening(), claim(50, 200));
    expect((i.used as string[]).slice(0, 4)).toEqual(["1", "1", "1", "0"]);
    expect((i.counted as string[]).slice(0, 4)).toEqual(["0", "1", "1", "0"]);
    expect(i.usd).toHaveLength(INCOME_PAYMENTS);
    expect((i.right as string[]).slice(0, 4)).toEqual(["0", "1", "1", "0"]);
  });

  it("mark one payment of every payer of the period", () => {
    const { payments } = opening({ payments: [pay(1, 100, 3), pay(1, 200, 1), pay(1, 200, 1), pay(1, 300, 2)] });
    expect(payersSince(payments, 200n)).toBe(2);
    const i = incomeInputs(7n, opening({ payments }), claim(3, 200, 2));
    expect((i.fresh as string[]).slice(0, 5)).toEqual(["0", "1", "0", "1", "0"]);
    expect(() => incomeInputs(7n, opening({ payments }), claim(3, 200, 3))).toThrow(/fewer different accounts/);
    expect(() => incomeInputs(7n, opening({ payments }), claim(3, 200, 0))).toThrow(/at least one/);
  });

  it("give a statement a number of its own", () => {
    const s = claim(50, 200, 2);
    const mine = incomeNullifier(7n, s);
    expect(incomeNullifier(7n, { ...s })).toBe(mine);
    const others = [incomeNullifier(8n, s), ...[{ minUsdE7: 1n }, { since: 1n }, { minPayers: 1 }, { purpose: new Uint8Array(32) }].map((x) => incomeNullifier(7n, { ...s, ...x }))];
    expect(new Set([mine, ...others]).size).toBe(6);
  });

  it("take the purpose as a number the circuit can hold", () => {
    expect(BigInt(incomeInputs(7n, opening(), claim(50, 200)).purpose as string)).toBeLessThan(FIELD);
  });

  it("refuse what the circuit cannot prove", () => {
    expect(() => incomeInputs(7n, opening(), claim(51, 200))).toThrow(/less than this amount/);
    expect(() => incomeInputs(7n, opening(), claim(0, 200))).toThrow(/more than zero/);
    expect(() => incomeInputs(7n, opening({ payments: [] }), claim(1, 0))).toThrow(/1 to 32/);
    expect(() => incomeInputs(7n, opening({ payments: Array(INCOME_PAYMENTS + 1).fill(pay(1, 1)) }), claim(1, 0))).toThrow(/1 to 32/);
    expect(() => incomeInputs(7n, opening({ siblings: [1n] }), claim(1, 0))).toThrow(/another depth/);
  });
});

describe("the numbers behind it", () => {
  it("a secret is new every time and shows itself only as its hash", () => {
    const [a, b] = [newIncomeSecret(), newIncomeSecret()];
    expect(a).not.toBe(b);
    expect(a).toBeLessThan(FIELD);
    expect(incomeOwner(a)).not.toBe(incomeOwner(b));
    // circomlib's own test value of Poseidon(1).
    expect(incomeOwner(1n)).toBe(18586133768512220936620570745912940619677854269274689475585506675881198879027n);
  });

  it("the order of the payments is part of the chain", () => {
    const [x, y] = [pay(1, 1), pay(2, 2)];
    expect(chainHead(chainHead(0n, x), y)).not.toBe(chainHead(chainHead(0n, y), x));
  });

  it("spaces around the purpose do not change it", async () => {
    expect(bytesToHex(await purposeHash(" Flat 12 "))).toBe(bytesToHex(await purposeHash("Flat 12")));
  });

  it("a proof is written with the imaginary part first", () => {
    const hex = encodeProof({ pi_a: ["1", "2", "1"], pi_b: [["3", "4"], ["5", "6"], ["1", "0"]], pi_c: ["7", "8", "1"] });
    const words = (s: string) => (s.match(/.{64}/g) ?? []).map((w) => Number(`0x${w}`));
    expect([words(hex.a), words(hex.b), words(hex.c)]).toEqual([[1, 2], [4, 3, 6, 5], [7, 8]]);
    expect(() => encodeProof({ pi_a: ["x"], pi_b: [], pi_c: [] })).toThrow("not a proof");
  });
});
