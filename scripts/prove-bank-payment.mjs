#!/usr/bin/env node
/**
 * Proof #26: an invoice paid from a bank by a client who signs first.
 *
 *   1. Creates a 2 EUR invoice payable in USDC and a passkey account for the
 *      client. The account is empty.
 *   2. The client signs one transfer of the due amount to the invoice's own
 *      deposit address. The API keeps it; it can pay nothing else.
 *   3. The client signs in at the SDF Test Anchor with the same passkey
 *      (SEP-45) and opens a deposit (SEP-24). The script prints the link: the
 *      form there plays the bank transfer.
 *   4. When the USDC arrives in the client's account, the API submits the
 *      signed transfer and locks it into the invoice.
 * The link carries a token for this one deposit and is not recorded.
 * Usage: node scripts/prove-bank-payment.mjs   (needs pnpm build and the deployer .env)
 */
import { bytesToHex, createSoftwarePasskey, explorerTx, fromE7, hexToBytes, sigDataToJson, signWithSoftwarePasskey } from "../packages/sdk/dist/index.js";
import { call, readDeployment, startApi, writeDeployment } from "./live-api.mjs";

const STEP = 26;
const WAIT_MS = 10 * 60_000;
const log = (m) => console.log(`[bank] ${m}`);

const api = await startApi();
try {
  const post = (path, body) => call(api.base, "POST", path, body);
  const read = (path) => call(api.base, "GET", path);
  const health = await read("/api/health");
  const passkey = await createSoftwarePasskey("paidmark.local");
  const { accountAddress: client } = await post("/api/passkey/deploy", { credentialIdHex: bytesToHex(passkey.credentialId), publicKeyHex65: bytesToHex(passkey.publicKey), fundTestXlm: false, rpId: passkey.rpId });
  const sign = async (challengeHex32) => sigDataToJson(await signWithSoftwarePasskey(passkey, hexToBytes(challengeHex32)));

  const created = await post("/api/invoices/create", {
    reference: "Logo design (bank transfer)",
    currency: "EUR",
    amount: "2",
    pay: "USDC",
    slippageBps: 300,
    milestones: [{ label: "Final files", bps: 10_000 }],
  });
  const id = created.invoiceId;
  const prep = await post(`/api/invoices/${id}/autopay/prepare`, { payer: client });
  await post(`/api/invoices/${id}/autopay/submit`, { requestId: prep.requestId, ...(await sign(prep.challengeHex32)) });
  log(`invoice #${id} (${created.txHash}); ${client} signed ${fromE7(prep.amountStroops)} USDC and holds nothing yet`);

  const challenge = await post("/api/anchor/sep45/challenge", { account: client });
  const { token } = await post("/api/anchor/sep45/token", {
    account: client,
    authorizationEntries: challenge.authorizationEntries,
    validUntilLedger: challenge.validUntilLedger,
    challengeHex32: challenge.challengeHex32,
    ...(await sign(challenge.challengeHex32)),
  });
  if (!token) throw new Error("the anchor did not accept the passkey account");
  // The anchor keeps a fee of at most 10% and takes amounts with two decimals.
  const amount = (Math.ceil((Number(prep.amountStroops) / 1e7 / 0.9) * 100 + 1) / 100).toFixed(2);
  const deposit = await post("/api/anchor/sep24/interactive", { kind: "deposit", token, account: client, amount });
  if (!deposit.url) throw new Error(`the anchor opened no deposit: ${deposit.anchorError}`);
  log(`open this link and send ${amount}: ${deposit.url}`);

  let order;
  for (const end = Date.now() + WAIT_MS; Date.now() < end; ) {
    await new Promise((r) => setTimeout(r, 4_000));
    order = await read(`/api/invoices/${id}/autopay?payer=${client}`);
    if (order.status !== "waiting") break;
  }
  const { invoice } = await read(`/api/invoices/${id}`);
  if (order?.status !== "paid" || invoice.status !== "Funded") throw new Error(`the order is ${order?.status} (${order?.error}), invoice #${id} is ${invoice.status}`);
  const bank = await post("/api/anchor/sep24/transaction", { token, id: deposit.id });
  log(`paid (${order.txHash}) after ${bank.amount_out ?? "?"} USDC arrived from the anchor`);

  const chain = await (await fetch(`${readDeployment().horizonUrl}/transactions/${order.txHash}`)).json();
  const dep = readDeployment();
  dep.proofs = [
    ...dep.proofs.filter((p) => p.step !== STEP),
    {
      step: STEP,
      title: `paidmark-escrow.fund_from_box #${id}: ${fromE7(prep.amountStroops)} USDC that the client signed for before having it, paid by itself when a SEP-24 bank deposit reached the client's passkey account`,
      txHash: order.txHash,
      ledger: chain.ledger,
      explorerUrl: explorerTx(order.txHash),
      feeBumped: Boolean(chain.fee_bump_transaction),
      feeSource: chain.fee_account ?? null,
      innerSource: health.channelPublicKey,
      passkeyAuthEntries: 0,
      contract: "paidmark-escrow",
      invoiceId: id,
      payer: client,
      anchor: { domain: "testanchor.stellar.org", transactionId: deposit.id, status: bank.status, amountIn: bank.amount_in ?? null, amountOut: bank.amount_out ?? null, stellarTxHash: bank.stellar_transaction_id ?? null },
      relatedTxs: [
        { label: "create_invoice", txHash: created.txHash },
        ...(bank.stellar_transaction_id ? [{ label: "anchor deposit", txHash: bank.stellar_transaction_id }] : []),
        { label: "signed transfer", txHash: order.transferTxHash },
      ],
    },
  ];
  writeDeployment(dep);
  log(`recorded Proof #${STEP} in deployments/testnet.json`);
} catch (e) {
  console.error(`[bank] FAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  api.stop();
}
