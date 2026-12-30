import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { findDeployment, loadDeployment } from "../src/commands.js";
import { exampleWork, paint, stepText, summaryText, type TryResult, type TryStep } from "../src/try.js";

const HASH = "ab".repeat(32);
const step: TryStep = { title: "The seller is paid", lines: ["19.50 XLM."], txHash: HASH, explorerUrl: `https://stellar.expert/explorer/testnet/tx/${HASH}` };

describe("paidmark try", () => {
  it("finds the contracts from any directory", () => {
    const d = loadDeployment(findDeployment("/"));
    expect(d.contracts.escrow.contractId).toMatch(/^C[A-Z2-7]{55}$/);
    expect(d.references.nativeXlmSac).toMatch(/^C[A-Z2-7]{55}$/);
  });

  it("has a picture to sell when nobody names a file", () => {
    expect([...readFileSync(exampleWork()).subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it("names the error of the contract at a refusal, and colours nothing in a pipe", () => {
    const plain = paint(false);
    expect(stepText({ ...step, refused: { code: 46, name: "PieceIsSound" } }, 7, plain)).toContain("REFUSED by the contract: #46 PieceIsSound");
    expect(stepText(step, 8, plain)).toBe(`8. The seller is paid\n   19.50 XLM.\n   ${step.explorerUrl}\n`);
    expect(stepText(step, 8, paint(true))).toContain("\u001b[1m");
  });

  it("ends with the receipt of the sale", () => {
    const r: TryResult = {
      network: "stellar:testnet",
      escrow: "C",
      sale: { invoiceId: 1178, sellerGotXlm: "19.5", receipt: "https://paidmark.onrender.com/?receipt=1178" },
      cheat: { invoiceId: 1179, sentXlm: "19.5", returnedXlm: "19.5" },
      steps: [step],
      seconds: 48,
    };
    const text = summaryText(r, paint(false));
    expect(text).toContain("Receipt: https://paidmark.onrender.com/?receipt=1178");
    expect(text).toContain("paidmark.tgz try <file>");
    expect(text).not.toContain("\u001b[");
  });
});
