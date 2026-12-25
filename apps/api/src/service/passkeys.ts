import {
  buildWebAuthnSigScVal,
  bytesToHex,
  rpIdHash,
  RECOVERY_DELAY_SECS,
  errorMessage,
  hexToBytes,
  scv,
  sigDataFromJson,
  toE7,
  type InvokeResult,
  type DelegatesAuthSigner,
  type SoftwarePasskey,
  type WebAuthnSigDataJson,
} from "@paidmark/sdk";
import { withinDemoFundingCap } from "../demo-limits.js";
import { recoveryCodeFor, verifyRecoveryCode } from "../guardian.js";
import {
  HttpError,
  type DeployPasskeyInput,
  type DeployPasskeyResult,
  type PasskeyAccountInfo,
  type PrepareInfo,
  type RecoverPasskeyInput,
  type RecoverPasskeyResult,
  type FinishRecoveryResult,
} from "../types.js";
import { PASSKEY_FUND_XLM, txInfo, contractErrorName } from "./core.js";
import { Funds } from "./funds.js";

/** Passkey accounts: opening one, reading its rules, and a new key for a lost device. */
export abstract class Passkeys extends Funds {
  /** The recovery guardian's Ed25519 seed keys the guardian recovery codes. */
  private recoveryCode(accountId: string): string {
    return recoveryCodeFor(this.guardian.rawSecretKey(), accountId);
  }

  async deployPasskey(input: DeployPasskeyInput): Promise<DeployPasskeyResult> {
    const credentialId = hexToBytes(input.credentialIdHex);
    const publicKey = hexToBytes(input.publicKeyHex65);
    const pinned = input.rpId ? await rpIdHash(input.rpId) : null;
    const rpIdHashHex = pinned ? bytesToHex(pinned) : null;
    const guardianPub = this.guardian.publicKey();
    const guardian = input.guardian ?? (input.enableGuardian ? guardianPub : null);
    const factory = this.d.contracts.accountFactory.contractId;
    const recoveryDelaySecs = guardian ? (input.recoveryDelaySecs ?? RECOVERY_DELAY_SECS) : 0;
    const requireVerification = input.requireVerification ?? false;
    // The factory salt binds the key and every rule, so a lookup only matches
    // an account that was opened with exactly these.
    const identity = [scv.bytes(credentialId), scv.bytes(publicKey), scv.accountRules({ guardian, recoveryDelaySecs, rpIdHash: pinned, requireVerification })];
    const [existing, predicted] = await Promise.all([
      this.chain.read<string | null>(factory, "get_account", identity).then((r) => r.value),
      this.chain.read<string>(factory, "predict_address", identity).then((r) => r.value),
    ]);
    if (existing) {
      const info = await this.getPasskey(existing);
      // Defense in depth: refuse to hand back an account whose on-chain
      // guardian or RP ID pin is not what the caller asked for.
      const wantRp = rpIdHashHex?.toLowerCase() ?? null;
      const haveRp = info.rpIdHashHex?.toLowerCase() ?? null;
      if (info.guardian !== guardian || haveRp !== wantRp || info.recoveryDelaySecs !== recoveryDelaySecs || info.requireVerification !== requireVerification) {
        throw new HttpError(
          409,
          `an account already exists at ${existing}, but not with the rules asked for (guardian ${info.guardian ?? "none"}, wait ${info.recoveryDelaySecs} s, RP ID hash ${haveRp ?? "none"}, verification ${info.requireVerification ? "required" : "optional"})`,
          "AccountParamsMismatch",
        );
      }
      // Credential ids and public keys are public on-chain, so a recovery
      // code is never handed out for an account this call did not create.
      return {
        accountAddress: existing,
        alreadyExisted: true,
        rpIdHashHex: info.rpIdHashHex,
        guardian: info.guardian,
        guardianIsApiGuardian: info.guardianIsApiGuardian,
        recoveryCode: null,
        tx: null,
        txHash: null,
        feeSponsoredStroops: null,
        fundingTxHash: null,
        fundedXlm: null,
      };
    }
    // The address is known before the account exists and can already hold tokens, so
    // the test money travels in the same ledger as the deployment.
    const [r, money] = await Promise.all([
      this.relay(factory, "deploy_passkey_account", identity),
      this.startingMoney(predicted, input),
    ]);
    const accountAddress = r.returnValue as string;
    if (accountAddress !== predicted) throw new Error(`factory deployed ${accountAddress}, not the predicted ${predicted}`);
    this.stateCache = null;
    const managed = guardian === guardianPub;
    return {
      accountAddress,
      alreadyExisted: false,
      rpIdHashHex,
      guardian,
      guardianIsApiGuardian: managed,
      recoveryCode: managed ? this.recoveryCode(accountAddress) : null,
      tx: txInfo(r),
      txHash: r.hash,
      feeSponsoredStroops: r.feeChargedStroops,
      fundingTxHash: money.txHash,
      fundedXlm: money.xlm,
    };
  }

  /**
   * Test money of a new account: what the open invoice `payInvoiceId` costs, so its payment can
   * follow at once, or else Testnet XLM. A failed invoice top-up is left to `fundPrepare`.
   */
  private async startingMoney(account: string, input: DeployPasskeyInput): Promise<{ txHash: string | null; xlm: string | null }> {
    if (input.payInvoiceId !== undefined) {
      try {
        const { inv, quoted } = await this.forPayment(input.payInvoiceId, input.payWith);
        const quote = await quoted;
        if (inv.status === "Draft" && !inv.payer && withinDemoFundingCap(inv.invoice_currency, inv.invoice_amount_e7)) {
          // The rate may move before the payment is signed; 2% more keeps the balance sufficient.
          return { txHash: await this.ensureSettlementFunds(account, inv, (BigInt(quote.pay_amount_stroops) * 102n) / 100n), xlm: null };
        }
      } catch (e) {
        this.warn(`test money for invoice ${input.payInvoiceId} not sent with the new account: ${errorMessage(e)}`);
        return { txHash: null, xlm: null };
      }
    }
    return input.fundTestXlm ? { txHash: await this.topUp(account, toE7(PASSKEY_FUND_XLM)), xlm: PASSKEY_FUND_XLM } : { txHash: null, xlm: null };
  }

  async getPasskey(accountId: string): Promise<PasskeyAccountInfo> {
    let signer: {
      credential_id: string;
      public_key: string;
      rp_id_hash: string | null;
      guardian: string | null;
      auth_count: number;
      rotation_count: number;
      created_ledger: number;
      recovery_delay_secs?: number;
      require_verification?: boolean;
    };
    let recovery: { credential_id: string; public_key: string; ready_at: string } | null;
    try {
      signer = (await this.chain.read<typeof signer>(accountId, "get_signer")).value;
      // An account of an earlier release has no waiting time, and no such function.
      recovery = signer.recovery_delay_secs === undefined ? null : (await this.chain.read<typeof recovery>(accountId, "get_recovery")).value;
    } catch (e) {
      throw new HttpError(404, `${accountId} is not a deployed paidmark-passkey-account (${contractErrorName(e)})`, "PasskeyAccountNotFound");
    }
    return {
      accountId,
      credentialIdHex: signer.credential_id,
      publicKeyHex: signer.public_key,
      rpIdHashHex: signer.rp_id_hash ?? null,
      guardian: signer.guardian ?? null,
      guardianIsApiGuardian: signer.guardian === this.guardian.publicKey(),
      recoveryDelaySecs: Number(signer.recovery_delay_secs ?? 0),
      requireVerification: signer.require_verification ?? false,
      recovery: recovery && { credentialIdHex: recovery.credential_id, publicKeyHex: recovery.public_key, readyAt: Number(recovery.ready_at) },
      authCount: Number(signer.auth_count),
      rotationCount: Number(signer.rotation_count),
      createdLedger: Number(signer.created_ledger),
    };
  }

  /**
   * CAP-71 guardian recovery of a lost passkey, first half: proposes another
   * one for the same `C...` account. The API's guardian key signs as the
   * registered delegate, and the account accepts it for this call only. The
   * new key waits for the account's delay, in which the old one can stop it.
   */
  async recoverPasskey(input: RecoverPasskeyInput): Promise<RecoverPasskeyResult> {
    const info = await this.getPasskey(input.accountId);
    if (!info.guardian) {
      throw new HttpError(409, `${input.accountId} has no recovery guardian; only its current passkey can replace itself`, "NoGuardian");
    }
    if (!info.guardianIsApiGuardian) {
      throw new HttpError(403, `${input.accountId} is guarded by ${info.guardian}, not by this API's recovery guardian; that guardian has to propose the new key`, "GuardianNotManaged");
    }
    if (!verifyRecoveryCode(this.guardian.rawSecretKey(), input.accountId, input.recoveryCode)) {
      throw new HttpError(403, "recovery code does not match this account", "InvalidRecoveryCode");
    }
    if (input.newRpId && info.rpIdHashHex) {
      const want = bytesToHex(await rpIdHash(input.newRpId));
      if (want !== info.rpIdHashHex.toLowerCase()) {
        throw new HttpError(400, `the account is pinned to another RP ID than ${input.newRpId}; the replacement passkey must belong to the same relying party`, "RpIdMismatch");
      }
    }
    const newCredentialId = input.newCredentialId.toLowerCase();
    const newPublicKey = input.newPublicKey.toLowerCase();
    if (newPublicKey === info.publicKeyHex.toLowerCase()) {
      throw new HttpError(400, "the replacement public key equals the current one", "SameKey");
    }
    const guardianSigner: DelegatesAuthSigner = { kind: "delegates", delegates: [this.guardian] };
    let r: InvokeResult;
    try {
      r = await this.relay(
        input.accountId,
        "propose_recovery",
        [scv.bytes(hexToBytes(newCredentialId)), scv.bytes(hexToBytes(newPublicKey))],
        { [input.accountId]: guardianSigner },
      );
    } catch (e) {
      throw new HttpError(422, `the account refused the proposal: ${contractErrorName(e)}`, "RecoveryFailed");
    }
    this.log(`CAP-71 guardian proposed a new passkey for ${input.accountId} (${r.hash})`);
    return {
      accountId: input.accountId,
      newCredentialId,
      newPublicKey,
      oldCredentialId: info.credentialIdHex,
      guardian: info.guardian,
      readyAt: Number(r.returnValue),
      waitSecs: info.recoveryDelaySecs,
      txHash: r.hash,
      tx: txInfo(r),
    };
  }

  /** The second half, open to anyone once the wait is over: `finish_recovery` puts the proposed passkey on the account. */
  async finishRecovery(accountId: string): Promise<FinishRecoveryResult> {
    const { recovery } = await this.getPasskey(accountId);
    if (!recovery) throw new HttpError(409, "nobody proposed a new key for this account", "RecoveryNotReady");
    let r: InvokeResult;
    try {
      r = await this.relay(accountId, "finish_recovery", []);
    } catch (e) {
      const name = contractErrorName(e);
      if (name === "RecoveryNotReady") throw new HttpError(409, `the new key takes over at ${new Date(recovery.readyAt * 1000).toISOString()}; until then the old one can stop it`, name);
      throw e;
    }
    const after = r.returnValue as { rotation_count?: number } | null;
    this.log(`the proposed passkey took over ${accountId} (${r.hash})`);
    return { accountId, newCredentialId: recovery.credentialIdHex, rotationCount: Number(after?.rotation_count ?? 1), txHash: r.hash, tx: txInfo(r) };
  }

  prepareCancelRecovery(accountId: string): Promise<PrepareInfo> {
    return this.prepare("cancel-recovery", 0, accountId, "cancel_recovery", [], { label: "cancel_recovery", contractId: accountId });
  }

  async verifyPasskey(input: { accountAddress?: string; publicKeyHex65?: string; rpId?: string; challengeHex32: string } & WebAuthnSigDataJson) {
    const sig = sigDataFromJson(input);
    const challenge = hexToBytes(input.challengeHex32);
    const sigVal = buildWebAuthnSigScVal(sig);
    try {
      if (input.accountAddress) {
        const r = await this.chain.read<boolean>(input.accountAddress, "verify_assertion_preview", [scv.bytes(challenge), sigVal]);
        return { verified: r.value === true, cpuInstructions: r.cpuInstructions, method: "paidmark-passkey-account.verify_assertion_preview", contractId: input.accountAddress };
      }
      const factory = this.d.contracts.accountFactory.contractId;
      const r = await this.chain.read<boolean>(factory, "verify_assertion", [
        scv.bytes(hexToBytes(input.publicKeyHex65!)),
        scv.bytes(challenge),
        sigVal,
        scv.option(input.rpId ? scv.bytes(await rpIdHash(input.rpId)) : null),
      ]);
      return { verified: r.value === true, cpuInstructions: r.cpuInstructions, method: "paidmark-account-factory.verify_assertion", contractId: factory };
    } catch (e) {
      throw new HttpError(422, `on-chain verification rejected the assertion: ${contractErrorName(e)}`, "VerificationFailed");
    }
  }

  /** Replaces the first key of a ready account by the visitor's. */
  async handOver(account: string, current: SoftwarePasskey, next: { credentialIdHex: string; publicKeyHex65: string }): Promise<{ txHash: string }> {
    const r = await this.relay(account, "rotate_passkey", [scv.bytes(hexToBytes(next.credentialIdHex)), scv.bytes(hexToBytes(next.publicKeyHex65))], { [account]: this.passkeySigner(current) });
    this.log(`ready account ${account} now belongs to its visitor (${r.hash})`);
    return { txHash: r.hash };
  }
}
