import {
  CCTP_FINALITY,
  CCTP_SOURCE_DOMAINS,
  CCTP_STELLAR_TESTNET,
  cctpAmountToStellarStroops,
  cctpAttestationUrl,
  contractToBytes32Hex,
  isForwardRecipient,
  parseCctpMessage,
  TESTNET_USDC_ISSUER,
  errorMessage,
  hexToBytes,
  scv,
  sigDataFromJson,
  withdrawalTransfer,
  type Sep24Transaction,
  type WebAuthnSigDataJson,
  type WithdrawalTransfer,
} from "@paidmark/sdk";
import { TestAnchor } from "../anchor.js";
import { HttpError, type CctpAttestationInfo, type CctpConfigInfo, type CctpReceiveResult, type PrepareInfo, type TxInfo } from "../types.js";
import { txInfo, type LiveServiceOptions } from "./core.js";
import { Milestones } from "./milestones.js";

/** The test bank (SEP-24, SEP-45) and Circle's CCTP. */
export abstract class Rails extends Milestones {
  private readonly anchor: TestAnchor;

  constructor(opts: LiveServiceOptions) {
    super(opts);
    this.anchor = new TestAnchor(this.fetchImpl, undefined, this.d.networkPassphrase);
  }

  /* ---------------- SDF Test Anchor (SEP-45 / SEP-24) ---------------- */

  anchorInfo() {
    return this.anchor.info("USDC");
  }

  async anchorChallenge(account: string) {
    if (!(await this.isPasskeyAccount(account))) {
      throw new HttpError(400, `${account} is not a deployed paidmark-passkey-account; SEP-45 here signs with a passkey account`, "NotPasskeyAccount");
    }
    const latest = await this.chain.latestLedger();
    return this.anchor.challenge(account, latest.sequence);
  }

  anchorToken(input: { account: string; authorizationEntries: string; validUntilLedger: number; challengeHex32?: string } & WebAuthnSigDataJson) {
    return this.anchor.token(input.account, input.authorizationEntries, input.validUntilLedger, sigDataFromJson(input), input.challengeHex32);
  }

  anchorInteractive(input: { kind: "deposit" | "withdraw"; token: string; account: string; assetCode: string; amount?: string }) {
    return this.anchor.interactive(input.kind, input.token, input.account, input.assetCode, input.amount);
  }

  anchorTransaction(token: string, id: string): Promise<Sep24Transaction> {
    return this.anchor.transaction(token, id);
  }

  /**
   * Cash out, step 1: the USDC transfer the anchor waits for, for the passkey
   * to sign. Destination, amount and memo id come from the anchor's own answer
   * to the signed-in account, never from the request.
   */
  async anchorCashoutPrepare(input: { token: string; id: string; account: string }): Promise<PrepareInfo & WithdrawalTransfer> {
    const tx = await this.anchor.transaction(input.token, input.id);
    let t: WithdrawalTransfer;
    try {
      t = withdrawalTransfer(tx, input.account, `USDC:${TESTNET_USDC_ISSUER}`);
    } catch (e) {
      throw new HttpError(409, errorMessage(e), "WithdrawalNotReady");
    }
    const amount = BigInt(t.amountStroops);
    if ((await this.chain.tokenBalance(this.d.references.usdcSac, input.account)) < amount) {
      throw new HttpError(409, `this account holds less than the ${tx.amount_in} USDC the anchor asks for`, "InsufficientFunds");
    }
    const args = [scv.address(input.account), scv.muxedAccount(t.anchorAccount, t.memoId), scv.i128(amount)];
    const p = await this.prepare("cashout", 0, input.account, "transfer", args, { amount, label: `USDC transfer to ${this.anchor.domain}`, contractId: this.d.references.usdcSac });
    return { ...p, ...t };
  }

  /** Cash out, step 2: submits the passkey-signed transfer, fee-bumped. */
  async anchorCashoutSubmit(requestId: string, sigJson: WebAuthnSigDataJson): Promise<{ txHash: string; tx: TxInfo }> {
    const p = this.takePending(requestId, "cashout");
    const r = await this.complete(p, sigDataFromJson(sigJson));
    return { txHash: r.hash, tx: txInfo(r) };
  }

  /* ---------------- Circle CCTP (domain 27) ---------------- */

  private cctpCache: { at: number; value: Promise<CctpConfigInfo> } | null = null;

  cctpConfig(): Promise<CctpConfigInfo> {
    if (this.cctpCache && Date.now() - this.cctpCache.at < 60_000) return this.cctpCache.value;
    const c = CCTP_STELLAR_TESTNET;
    const value = (async (): Promise<CctpConfigInfo> => {
      const live: CctpConfigInfo["live"] = { localDomain: null, messengerPaused: null, forwarderMessenger: null, forwarderTransmitter: null, reachable: false, error: null };
      try {
        const [domain, paused, fm, ft] = await Promise.all([
          this.chain.read<number>(c.messageTransmitter, "get_local_domain"),
          this.chain.read<boolean>(c.tokenMessengerMinter, "paused"),
          this.chain.read<string>(c.cctpForwarder, "get_token_messenger_minter"),
          this.chain.read<string>(c.cctpForwarder, "get_message_transmitter"),
        ]);
        Object.assign(live, { localDomain: Number(domain.value), messengerPaused: paused.value === true, forwarderMessenger: fm.value, forwarderTransmitter: ft.value });
        live.reachable = live.localDomain === c.domain && fm.value === c.tokenMessengerMinter && ft.value === c.messageTransmitter;
      } catch (e) {
        live.error = errorMessage(e);
      }
      // Circle's fee for a fast transfer, in basis points; null when Circle does not answer.
      const sourceDomains = await Promise.all(
        CCTP_SOURCE_DOMAINS.map(async (d) => {
          const fees = await this.fetchImpl(`${c.attestationApi}/v2/burn/USDC/fees/${d.domain}/${c.domain}`)
            .then(async (r) => JSON.parse(await r.text()) as { finalityThreshold: number; minimumFee: number }[])
            .catch(() => null);
          const fast = Array.isArray(fees) ? fees.find((f) => f.finalityThreshold === CCTP_FINALITY.fast) : undefined;
          return { ...d, fastFeeBps: typeof fast?.minimumFee === "number" ? fast.minimumFee : null };
        }),
      );
      return {
        domain: c.domain,
        tokenMessengerMinter: c.tokenMessengerMinter,
        messageTransmitter: c.messageTransmitter,
        cctpForwarder: c.cctpForwarder,
        cctpForwarderBytes32: contractToBytes32Hex(c.cctpForwarder),
        attestationApi: c.attestationApi,
        sourceDomains,
        live,
        note: "Burn with depositForBurnWithHook: destinationDomain 27, mintRecipient and destinationCaller = CctpForwarder bytes32, hookData = forwardRecipient (your C... passkey account). The forwarder cannot pay a W... invoice address directly, so the USDC lands in your passkey account and one passkey tap pays the invoice.",
      };
    })();
    this.cctpCache = { at: Date.now(), value };
    value.catch(() => {
      this.cctpCache = null;
    });
    return value;
  }

  async cctpAttestation(sourceDomain: number, txHash: string): Promise<CctpAttestationInfo> {
    let res;
    try {
      res = await this.fetchImpl(cctpAttestationUrl(sourceDomain, txHash), { headers: { accept: "application/json" } });
    } catch (e) {
      throw new HttpError(502, `Circle attestation API is unreachable: ${errorMessage(e)}`, "UpstreamError");
    }
    const text = await res.text();
    let body: { messages?: { status?: string; message?: string; attestation?: string }[]; error?: string } = {};
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      /* non-JSON */
    }
    const messages = (body.messages ?? []).map((m) => {
      let decoded: ReturnType<typeof parseCctpMessage> | null = null;
      try {
        decoded = m.message && m.message !== "0x" ? parseCctpMessage(m.message) : null;
      } catch {
        decoded = null;
      }
      const ready = m.status === "complete" && !!m.attestation && m.attestation !== "PENDING" && decoded?.destinationDomain === CCTP_STELLAR_TESTNET.domain;
      return { status: m.status ?? null, message: m.message ?? null, attestation: m.attestation ?? null, decoded, forwardRecipient: decoded?.body?.forwardRecipient ?? null, readyToReceive: ready };
    });
    return { sourceDomain, txHash, status: res.status, messages, error: res.status === 200 ? null : (body.error ?? text.slice(0, 300)) };
  }

  /**
   * Relays `CctpForwarder.mint_and_forward(message, attestation)`: Circle's
   * attestation authorizes the mint, the forwarder sends the USDC to the
   * `forwardRecipient` in the hook data. Fee-bumped, 0 XLM for the buyer.
   */
  async cctpReceive(input: { message: string; attestation: string }): Promise<CctpReceiveResult> {
    const c = CCTP_STELLAR_TESTNET;
    const m = parseCctpMessage(input.message);
    const fwd = contractToBytes32Hex(c.cctpForwarder);
    if (m.destinationDomain !== c.domain) throw new HttpError(400, `message is for domain ${m.destinationDomain}, not Stellar (27)`, "WrongDomain");
    if (m.destinationCaller !== fwd || m.body?.mintRecipient !== fwd) {
      throw new HttpError(400, "message does not route through the CctpForwarder (mintRecipient and destinationCaller must both be the forwarder)", "NotForwarderMessage");
    }
    const recipient = m.body.forwardRecipient;
    if (!recipient || !isForwardRecipient(recipient)) throw new HttpError(400, "hook data has no valid forwardRecipient", "NoForwardRecipient");
    const args = [scv.bytes(hexToBytes(input.message.replace(/^0x/, ""))), scv.bytes(hexToBytes(input.attestation.replace(/^0x/, "")))];
    try {
      await this.chain.read(c.cctpForwarder, "mint_and_forward", args);
    } catch (e) {
      throw new HttpError(422, `mint_and_forward rejected in simulation: ${errorMessage(e)}`, "CctpReceiveRejected");
    }
    const r = await this.relay(c.cctpForwarder, "mint_and_forward", args);
    this.stateCache = null;
    return { forwardRecipient: recipient, amountStroops: cctpAmountToStellarStroops(BigInt(m.body.amount) - BigInt(m.body.feeExecuted)).toString(), txHash: r.hash, tx: txInfo(r) };
  }
}
