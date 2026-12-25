// Writes the proof the contract's tests check: `node fixture.mjs`, after new keys were made.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { encodeProof, incomeInputs, incomeNullifier, incomeOwner, purposeHash } from "@paidmark/sdk";
import * as snarkjs from "snarkjs";
import { IncomeTree } from "./ledger.mjs";

const path = (p) => fileURLToPath(new URL(p, import.meta.url));
const E7 = 10_000_000n;
// The same payments as in `test.rs`: two earners, the second one proves.
const FIRST = 7n;
const SECOND = 11n;
const tree = new IncomeTree();
tree.add(incomeOwner(FIRST), [{ usdE7: 9000n * E7, paidAt: 1000n, payer: 1 }]);
tree.add(incomeOwner(SECOND), [100n, 700n, 800n].map((usd, i) => ({ usdE7: usd * E7, paidAt: 2000n + BigInt(i) * 1000n, payer: i === 1 ? 2 : 1 })));
const opening = tree.opening(incomeOwner(SECOND));
const purpose = await purposeHash("Flat 12");
const statement = { minUsdE7: 1500n * E7, since: 3000n, minPayers: 2, purpose };
const inputs = incomeInputs(SECOND, opening, statement);
const { proof } = await snarkjs.groth16.fullProve(inputs, path("../apps/web/public/zk/income.wasm"), path("../apps/web/public/zk/income.zkey"));
const { a, b, c } = encodeProof(proof);
const word = (v) => v.toString(16).padStart(64, "0");
const line = (name, size, hex) => `pub const ${name}: [u8; ${size}] = hex(b"${hex}");\n`;
writeFileSync(
  path("../contracts/paidmark-income/src/fixture.rs"),
  "//! Written by `circuits/fixture.mjs`: a proof for the payments in `test.rs`.\n\nuse crate::hex;\n\n" +
    line("FIRST_OWNER", 32, word(incomeOwner(FIRST))) +
    line("SECOND_OWNER", 32, word(incomeOwner(SECOND))) +
    line("ROOT", 32, word(opening.root)) +
    line("PURPOSE", 32, Buffer.from(purpose).toString("hex")) +
    line("NULLIFIER", 32, word(incomeNullifier(SECOND, statement))) +
    line("PROOF_A", 64, a) + line("PROOF_B", 128, b) + line("PROOF_C", 64, c),
);
process.exit(0);
