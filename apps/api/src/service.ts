/**
 * Live Testnet implementation of the Paidmark API.
 *
 * Every write goes through the gasless sponsor relayer: the inner
 * transaction's source is a relayer channel account and it is wrapped in a
 * `FeeBumpTransaction` whose fee source is the sponsor. Passkey accounts
 * therefore never hold XLM for fees.
 *
 * The parts stand on each other, one file each, and none uses a later one:
 *   core        keys, the queue of transactions, the relayer, reads of one invoice
 *   funds       test money of the demo payer and the demo studio
 *   passkeys    accounts and their recovery
 *   invoices    create, requote, cancel, refund
 *   payments    deposit boxes, demo payments, reconcile, returns
 *   milestones  delivery, approval, dispute, payout
 *   rails       the test bank and CCTP
 *   reports     state, books, statistics, audit
 */
import { errorMessage, friendbotFund, importSoftwarePasskey } from "@paidmark/sdk";
import type { ApiService } from "./types.js";
import { Reports } from "./service/reports.js";

export { DEMO_RP_ID, type LiveServiceOptions } from "./service/core.js";
export { EXCESS_REF_DOMAIN, excessRefFor } from "./service/payments.js";

/** Live implementation of the API on Stellar Testnet. */
export class LiveService extends Reports implements ApiService {
  /** Funds ephemeral keys via Friendbot and loads the demo payer passkey. */
  async init(): Promise<void> {
    // The arbiter and the guardian only sign auth entries (no fees), but a
    // G... account must exist on the ledger for its signature to verify.
    for (const [name, kp, eph] of [
      ["fee sponsor", this.sponsor, this.ephemeral.sponsor],
      ["relayer channel", this.channel, this.ephemeral.channel],
      ["escrow arbiter", this.arbiter, this.ephemeral.arbiter],
      ["recovery guardian", this.guardian, this.ephemeral.guardian],
    ] as const) {
      if (eph || !(await this.accountExists(kp.publicKey()))) {
        await friendbotFund(kp.publicKey());
        this.log(`${eph ? "ephemeral " : ""}${name} funded by Friendbot: ${kp.publicKey()}`);
      } else {
        this.log(`${name}: ${kp.publicKey()}`);
      }
    }
    void this.openLanes();
    this.ensureStudio().catch((e: unknown) => this.warn(`demo studio accounts not ready, the next invoice tries again: ${errorMessage(e)}`));
    if (this.demoEnv.account && this.demoEnv.passkeyB64) {
      const exported = JSON.parse(Buffer.from(this.demoEnv.passkeyB64, "base64").toString("utf8"));
      this.demo = { account: this.demoEnv.account, passkey: await importSoftwarePasskey(exported) };
      this.log(`demo payer passkey account: ${this.demo.account}`);
    } else {
      this.log("no demo payer passkey configured; one is created on first demo payment");
    }
  }
}
