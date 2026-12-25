import { expect, it } from "vitest";
import { awardState } from "../src/award.js";

const chain = (review: object) => ({ read: async () => ({ value: [review] }) }) as never;
const look = (review: object) => awardState(chain({ released: false, file_hash: "aa", awarded_at: "0", ...review }), "C", 1, 0, "aa");

it("gives the key only while the money is set aside for this very delivery", async () => {
  expect(await look({})).toBe("locked");
  expect(await look({ awarded_at: "17" })).toBe("awarded");
  expect(await look({ awarded_at: "17", released: true })).toBe("over");
  expect(await look({ awarded_at: "17", file_hash: "bb" })).toBe("over");
  expect(await look({ file_hash: null })).toBe("over");
});
