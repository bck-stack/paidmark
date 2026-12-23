import { describe, expect, it } from "vitest";
import { PaidmarkContractError, errorMessage, toError } from "../src/errors.js";

describe("errorMessage", () => {
  it.each([
    [{ code: -32600, message: "invalid request" }, "invalid request (code -32600)"],
    [{ code: -32602, message: "invalid parameters", data: "missing xdr" }, "invalid parameters: missing xdr (code -32602)"],
    [{ error: { message: "nested failure" } }, "nested failure"],
    [{ error: "plain string error" }, "plain string error"],
    [{ response: { data: { title: "Transaction Failed", extras: { result_codes: { transaction: "tx_bad_seq" } } } } }, "Transaction Failed"],
    [new Error("boom"), "boom"],
    ["already a string", "already a string"],
    [42, "42"],
  ])("reads %j as %s", (input, expected) => {
    expect(errorMessage(input)).toBe(expected);
  });

  it("never produces [object Object] for non-Error values", () => {
    const samples: unknown[] = [
      {},
      { foo: 1, bar: { baz: [1, 2] } },
      { error: {} },
      { message: "[object Object]", status: 502 },
      new Error("[object Object]"),
      Object.create(null),
      { toString: () => "[object Object]" },
      { amount: 10n },
      null,
      undefined,
      "[object Object]",
    ];
    for (const s of samples) {
      const m = errorMessage(s);
      expect(m).not.toContain("[object Object]");
      expect(m.length).toBeGreaterThan(0);
    }
    expect(errorMessage({ foo: 1, bar: { baz: [1, 2] } })).toBe('{"foo":1,"bar":{"baz":[1,2]}}');
    expect(errorMessage({ amount: 10n })).toBe('{"amount":"10"}');
  });

  it("handles circular objects and truncates long messages", () => {
    const loop: Record<string, unknown> = { name: "x" };
    loop.self = loop;
    expect(errorMessage(loop)).not.toContain("[object Object]");
    const long = errorMessage({ message: "a".repeat(5000) }, 100);
    expect(long).toHaveLength(100);
    expect(long.endsWith("...")).toBe(true);
  });

  it("toError wraps plain objects and keeps real errors", () => {
    const rpc = { code: -32603, message: "internal error" };
    const e = toError(rpc);
    expect(e).toBeInstanceOf(Error);
    expect(e.message).toBe("internal error (code -32603)");
    expect((e as { cause?: unknown }).cause).toBe(rpc);
    const contract = new PaidmarkContractError("HostError: Error(Contract, #22)");
    expect(toError(contract)).toBe(contract);
  });
});
