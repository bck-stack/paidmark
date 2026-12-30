import { STUDIO_MIN_SPLIT_BPS } from "../demo-studio.js";
import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  Keypair,
  StrKey,
  PaidmarkContractError,
  bytesToHex,
  hexToBytes,
  scv,
  sigDataFromJson,
  sigDataToJson,
  signWithSoftwarePasskey,
  type ExternalSignature,
  type AuthSigner,
  type MilestoneReceiptJson,
  type SoftwarePasskey,
  type WebAuthnSigDataJson,
  type xdr,
  parcelHash,
  type BadPiece,
  offerSeal,
} from "@paidmark/sdk";
import { SPOILED_REFERENCE } from "../demo-work.js";
import { OfferDesk } from "../offer-desk.js";
import { Settlement } from "../settlement.js";
import { HttpError, type CreateInvoiceInput, type InvoiceView, type MilestoneAction, type MilestoneDetails, type PrepareInfo, type TxInfo, type WalletSigJson } from "../types.js";
import { type Pending, Mutex, txInfo, contractErrorName } from "./core.js";
import { Payments } from "./payments.js";

/** What the invoices of the ready desk say. */
const READY_INVOICE = {
  reference: "North Quay brand sheet",
  currency: "EUR",
  amount: "2",
  pay: "USDC",
  slippageBps: 300,
  expiryDays: 30,
  milestones: [{ label: "Brand sheet", bps: 10_000 }],
} as const satisfies CreateInvoiceInput;
/** Most milestones an invoice can have, as in the escrow contract. */
const MAX_MILESTONES = 5;
/** Actions submitted through the generic `submitPrepared`. */
const GENERIC_ACTIONS = new Set<Pending["action"]>(["fund", "release", "deliver", "dispute", "resolve", "offer", "seal", "income", "cancel-recovery"]);

/** `Option<FileLock>` of the escrow. */
const fileLock = (keyHash?: string, piecesRoot?: string): xdr.ScVal =>
  scv.option(keyHash && piecesRoot ? scv.struct({ key_hash: scv.bytes(hexToBytes(keyHash)), pieces_root: scv.bytes(hexToBytes(piecesRoot)) }) : null);

/** Delivery, approval, dispute and payout of a milestone. */
export abstract class Milestones extends Payments {
  /** Follows approved files until their money has moved. */
  readonly settlement = new Settlement({
    call: (method, args) => this.callEscrow(method, args),
    reviewOf: (id) => this.readReview(id),
    receiptOf: async (id, idx) => {
      const receipts = (await this.chain.read<MilestoneReceiptJson[]>(this.escrowId(), "get_receipts", [scv.u64(id)])).value ?? [];
      const receipt = receipts.find((x) => x.milestone_index === idx);
      if (!receipt) return null;
      return { txHash: this.txLog.get(id)?.releases[String(idx)] ?? null, receipt };
    },
    note: (id, idx, r) => this.noteTx(id, "release", r.hash, idx),
    onSwept: (kind, id, idx, txHash) => this.onSwept(kind, id, idx, txHash),
    onChange: () => (this.stateCache = null),
    log: (m) => this.log(m),
    warn: (m) => this.warn(m),
  });
  /** Told about money that moved without a request waiting for it. */
  onSwept: (kind: "paid" | "returned", id: number, milestoneIndex: number, txHash: string) => void = () => undefined;
  /** Holds sealed numbers until both sides have given theirs. */
  offers: OfferDesk | null = null;
  private readonly offerLock = new Mutex();

  /**
   * The payer's approval. For a locked file it sets the money aside; with
   * `confirmHash` the payer's device can end the check itself by showing the
   * secret behind it.
   */
  async releasePrepare(id: number, milestoneIndex: number, confirmHash?: string): Promise<PrepareInfo> {
    const inv = await this.readInvoice(id);
    if (inv.status !== "Funded" && inv.status !== "PartiallyReleased") {
      throw new HttpError(409, `invoice ${id} is ${inv.status}; only funded invoices can release`, "InvalidInvoiceState");
    }
    if (!inv.payer || !(await this.canSign(inv.payer))) {
      throw new HttpError(409, `invoice ${id} payer cannot sign here: it is neither a Stellar account nor a passkey account`, "Unauthorized");
    }
    if (milestoneIndex >= inv.milestones.length) throw new HttpError(400, "milestone index out of range", "InvalidMilestoneIndex");
    if (inv.released[milestoneIndex]) throw new HttpError(409, "milestone already released", "MilestoneAlreadyReleased");
    await this.assertFileHere(id, milestoneIndex);
    return this.prepare("release", id, inv.payer, "release_milestone", this.approval(id, milestoneIndex, confirmHash), { milestoneIndex });
  }

  private approval(id: number, milestoneIndex: number, confirmHash?: string): xdr.ScVal[] {
    return [scv.u64(id), scv.u32(milestoneIndex), scv.option(confirmHash ? scv.bytes(hexToBytes(confirmHash)) : null)];
  }

  /** Nobody approves a locked file that never reached this server. */
  private async assertFileHere(id: number, milestoneIndex: number): Promise<void> {
    const review = (await this.readReview(id))?.[milestoneIndex];
    if (review?.key_hash && !review.released && !(await this.settlement.files?.has(id, milestoneIndex, review))) {
      throw new HttpError(409, "the file of this milestone has not arrived here yet; the studio has to send it before it can be approved", "FileMissing");
    }
  }

  async settleDelivery(id: number, milestoneIndex: number, secretHex: string | null) {
    const { result, receipt, alreadySettled } = await this.settlement.settle(id, milestoneIndex, secretHex);
    return { txHash: result.hash, tx: txInfo(result), receipt, ...(alreadySettled ? { alreadySettled: true } : {}) };
  }

  async proveBadPiece(id: number, milestoneIndex: number, bad: BadPiece) {
    const { result, returnedStroops } = await this.settlement.refute(id, milestoneIndex, bad);
    return { txHash: result.hash, tx: txInfo(result), returnedStroops };
  }

  followAward(id: number, milestoneIndex: number): Promise<void> {
    return this.settlement.follow(id, milestoneIndex);
  }

  /**
   * Contractor protection, signed in the browser by a passkey account or a wallet:
   * `deliver` is `mark_milestone_delivered` by the lead contractor (first
   * split recipient), `dispute` is `dispute_milestone` by the payer,
   * `resolve` is `resolve_dispute` by the arbiter the invoice names and
   * `offer` is `offer_split` and `seal` is `seal_offer` by either side.
   */
  async milestonePrepare(id: number, milestoneIndex: number, action: MilestoneAction, details: MilestoneDetails = {}): Promise<PrepareInfo> {
    const { fileHash, keyHash, piecesRoot, payStudio, side, studioBps, seal } = details;
    if (action === "seal" && (!side || seal === undefined)) throw new HttpError(400, "a sealed offer needs side and seal", "MissingOffer");
    if (action === "offer" && (!side || studioBps === undefined)) throw new HttpError(400, "an offer needs side and studioBps", "MissingOffer");
    if (action === "resolve" && payStudio === undefined) throw new HttpError(400, "a decision needs payStudio", "MissingDecision");
    if (action === "deliver" && !fileHash) throw new HttpError(400, "a delivery needs the SHA-256 of the delivered file", "MissingDeliveryHash");
    if (action === "deliver" && !keyHash !== !piecesRoot) throw new HttpError(400, "a locked file needs both keyHash and piecesRoot", "MissingDeliveryHash");
    const inv = await this.readInvoice(id);
    if (inv.status !== "Funded" && inv.status !== "PartiallyReleased") {
      throw new HttpError(409, `invoice ${id} is ${inv.status}; only funded invoices have milestones under review`, "InvalidInvoiceState");
    }
    if (milestoneIndex >= inv.milestones.length) throw new HttpError(400, "milestone index out of range", "InvalidMilestoneIndex");
    if (inv.released[milestoneIndex]) throw new HttpError(409, "milestone already released", "MilestoneAlreadyReleased");
    if (action === "resolve" && !inv.arbiter) throw new HttpError(409, `invoice ${id} names no arbiter: the two sides agree on a split, or the deadline settles it`, "NoArbiter");
    const bySide = side === "studio" ? { signer: inv.splits[0]?.recipient, role: "lead contractor (first split recipient)" } : { signer: inv.payer, role: "payer" };
    const { signer, role, method } = {
      deliver: { signer: inv.splits[0]?.recipient, role: "lead contractor (first split recipient)", method: "mark_milestone_delivered" },
      dispute: { signer: inv.payer, role: "payer", method: "dispute_milestone" },
      resolve: { signer: inv.arbiter, role: "arbiter", method: "resolve_dispute" },
      offer: { ...bySide, method: "offer_split" },
      seal: { ...bySide, method: "seal_offer" },
    }[action];
    if (!signer || !(await this.canSign(signer))) {
      throw new HttpError(409, `invoice ${id} ${role} is neither a Stellar account nor a passkey account; it must sign ${method} with its own wallet`, "Unauthorized");
    }
    const args = [scv.u64(id), scv.u32(milestoneIndex)];
    if (action === "deliver") args.push(scv.bytes(hexToBytes(fileHash!)), fileLock(keyHash, piecesRoot));
    if (action === "resolve") args.push(scv.bool(payStudio!));
    if (action === "offer") args.push(scv.address(signer), scv.option(studioBps === null ? null : scv.u32(studioBps!)));
    if (action === "seal") args.push(scv.address(signer), scv.option(seal === null ? null : scv.bytes(hexToBytes(seal!))));
    return this.prepare(action, id, signer, method, args, { milestoneIndex });
  }

  /** Takes one side's number and salt. With both here they are opened in one transaction; the seals carry the signatures. */
  async openOffer(id: number, milestoneIndex: number, side: "client" | "studio", studioBps: number, saltHex: string): Promise<{ opened: { settled: boolean; txHash: string; tx: TxInfo } | null }> {
    const desk = this.offers;
    if (!desk) throw new HttpError(409, "this server opens no sealed offers", "OffersOff");
    const review = async () => (await this.readReview(id))?.[milestoneIndex];
    await desk.take(id, milestoneIndex, side, { studioBps, salt: saltHex }, await review());
    return this.offerLock.run(async () => {
      const now = await review();
      const both = now && !now.released ? await desk.both(id, milestoneIndex, now) : null;
      if (!both) return { opened: null };
      const args = [scv.u64(id), scv.u32(milestoneIndex), scv.u32(both.client.studioBps), scv.bytes(hexToBytes(both.client.salt)), scv.u32(both.studio.studioBps), scv.bytes(hexToBytes(both.studio.salt))];
      const r = await this.callEscrow("open_offers", args);
      await desk.forget(id, milestoneIndex);
      const settled = both.client.studioBps >= both.studio.studioBps;
      if (r.returnValue != null) this.noteTx(id, "release", r.hash, milestoneIndex);
      else if (settled) void this.settlement.follow(id, milestoneIndex);
      this.stateCache = null;
      return { opened: { settled, txHash: r.hash, tx: txInfo(r) } };
    });
  }

  /**
   * The demo studio's answer to a sealed offer: it seals the least it would
   * take, half, without knowing the other number, and hands that to the desk.
   */
  studioAnswerSeal(id: number, milestoneIndex: number): Promise<{ settled: boolean; txHash: string } | null> {
    return this.studioLock.run(async () => {
      const [inv, reviews] = await Promise.all([this.readInvoice(id), this.readReview(id)]);
      this.requireDemoStudio(inv);
      const review = reviews?.[milestoneIndex];
      if (!review || review.released || review.awarded_at !== "0" || !review.payer_sealed) return null;
      // One salt per round, so a second try after a failure makes the same seal.
      const salt = createHmac("sha256", this.studio.contractor.rawSecretKey()).update(`paidmark-sealed-offer-v1:${this.escrowId()}:${id}/${milestoneIndex}/${review.payer_sealed}`).digest("hex");
      const seal = await offerSeal({ invoice: id, milestone: milestoneIndex, side: "studio", studioBps: STUDIO_MIN_SPLIT_BPS, saltHex: salt });
      if (review.contractor_sealed !== seal) {
        await this.chain.invoke({
          source: this.studio.contractor,
          feeBump: this.sponsor,
          contractId: this.escrowId(),
          method: "seal_offer",
          args: [scv.u64(id), scv.u32(milestoneIndex), scv.address(this.studio.contractor.publicKey()), scv.option(scv.bytes(hexToBytes(seal)))],
        });
      }
      return (await this.openOffer(id, milestoneIndex, "studio", STUDIO_MIN_SPLIT_BPS, salt)).opened;
    });
  }

  /**
   * An invoice of the ready desk: created, paid from the account that `key`
   * controls, and delivered by the demo studio, which `report` tells about it.
   */
  async prepareReadyInvoice(key: SoftwarePasskey, spoiled: boolean, report: (id: number, ledger: number) => Promise<unknown>): Promise<{ id: number; account: string }> {
    const created = await this.createInvoice(spoiled ? { ...READY_INVOICE, reference: SPOILED_REFERENCE } : READY_INVOICE);
    const id = created.invoiceId;
    const { accountAddress: account } = await this.deployPasskey({
      credentialIdHex: bytesToHex(key.credentialId),
      publicKeyHex65: bytesToHex(key.publicKey),
      rpId: key.rpId,
      fundTestXlm: false,
      payInvoiceId: id,
    });
    const prep = await this.fundPrepare(id, account);
    await this.submitPrepared(prep.requestId, sigDataToJson(await signWithSoftwarePasskey(key, hexToBytes(prep.challengeHex32))));
    await report(id, created.tx.ledger);
    for (let tries = 40; tries > 0; tries--) {
      if ((await this.readReview(id))?.[0]?.key_hash) return { id, account };
      await new Promise((r) => setTimeout(r, 3_000));
    }
    throw new Error(`the demo studio did not deliver invoice #${id}`);
  }

  /** 409 unless the demo studio is the lead contractor of the invoice, so its keys may act on it. */
  private requireDemoStudio(inv: InvoiceView): void {
    if (inv.splits[0]?.recipient !== this.studio.contractor.publicKey()) {
      throw new HttpError(409, `invoice ${inv.id} does not pay the demo studio; its own contractor and arbiter sign for it`, "NotDemoStudio");
    }
  }

  /**
   * Marks the next open milestone delivered. The client may approve that very
   * milestone while the delivery is on its way; the contract then refuses it, and
   * the ledger is read again for the milestone that comes after.
   */
  async studioDeliver(id: number) {
    const overtaken = (e: unknown) => e instanceof PaidmarkContractError && e.errorName === "MilestoneAlreadyReleased";
    for (let left = MAX_MILESTONES; ; left--) {
      try {
        return await this.deliverOpenMilestone(id);
      } catch (e) {
        if (left <= 1 || !overtaken(e)) throw e;
        this.log(`invoice #${id}: the client approved a milestone before its delivery arrived; looking for the next one`);
      }
    }
  }

  private deliverOpenMilestone(id: number) {
    return this.studioLock.run(async () => {
      const [inv, reviews] = await Promise.all([this.readInvoice(id), this.readReview(id)]);
      this.requireDemoStudio(inv);
      const milestoneIndex = inv.released.findIndex((r) => !r);
      const open = inv.status === "Funded" || inv.status === "PartiallyReleased";
      if (!open || milestoneIndex < 0 || reviews?.some((r) => !r.released && r.delivered_at !== "0")) return null;
      const kind = inv.reference === SPOILED_REFERENCE ? "spoiled" : milestoneIndex === 0 && inv.milestones.length > 1 ? "first" : "final";
      const { slip } = await this.demoWork.parcel(id, milestoneIndex, kind);
      const r = await this.chain.invoke({
        source: this.studio.contractor,
        feeBump: this.sponsor,
        contractId: this.escrowId(),
        method: "mark_milestone_delivered",
        args: [scv.u64(id), scv.u32(milestoneIndex), scv.bytes(hexToBytes(await parcelHash(slip))), fileLock(slip.key, slip.pieces)],
      });
      this.stateCache = null;
      return { milestoneIndex, txHash: r.hash, tx: txInfo(r) };
    });
  }

  async studioArbitrate(id: number, milestoneIndex: number, payStudio: boolean): Promise<{ txHash: string; tx: TxInfo }> {
    const inv = await this.readInvoice(id);
    this.requireDemoStudio(inv);
    if (inv.arbiter !== this.arbiter.publicKey()) {
      throw new HttpError(409, inv.arbiter ? `invoice ${id} names its own arbiter, ${inv.arbiter}; only that account can decide` : `invoice ${id} names no arbiter`, "ArbiterNotManaged");
    }
    await this.requireManagedArbiter("decide a dispute", "resolve_dispute");
    const args = [scv.u64(id), scv.u32(milestoneIndex), scv.bool(payStudio)];
    try {
      await this.chain.read(this.escrowId(), "resolve_dispute", args);
    } catch (e) {
      const name = contractErrorName(e);
      throw new HttpError(422, `resolve_dispute rejected in simulation: ${name}`, name);
    }
    const r = await this.relay(this.escrowId(), "resolve_dispute", args, { [this.arbiter.publicKey()]: this.arbiter });
    if (payStudio && r.returnValue) this.noteTx(id, "release", r.hash, milestoneIndex);
    else if (payStudio) void this.settlement.follow(id, milestoneIndex);
    this.stateCache = null;
    return { txHash: r.hash, tx: txInfo(r) };
  }

  /**
   * The demo studio's answer to a split the client offers: it takes half or
   * more, and asks for half when it is offered less. Null without an open offer.
   */
  studioAnswerOffer(id: number, milestoneIndex: number): Promise<{ studioBps: number; settled: boolean; txHash: string; tx: TxInfo } | null> {
    return this.studioLock.run(async () => {
      const [inv, reviews] = await Promise.all([this.readInvoice(id), this.readReview(id)]);
      this.requireDemoStudio(inv);
      const review = reviews?.[milestoneIndex];
      if (!review || review.released || review.awarded_at !== "0" || review.payer_offer === null) return null;
      const studioBps = Math.max(review.payer_offer, STUDIO_MIN_SPLIT_BPS);
      if (review.contractor_offer === studioBps) return null;
      const r = await this.chain.invoke({
        source: this.studio.contractor,
        feeBump: this.sponsor,
        contractId: this.escrowId(),
        method: "offer_split",
        args: [scv.u64(id), scv.u32(milestoneIndex), scv.address(this.studio.contractor.publicKey()), scv.option(scv.u32(studioBps))],
      });
      // The studio took the client's number. For a locked file the money is set aside first, so there is no receipt yet.
      const settled = studioBps === review.payer_offer;
      if (r.returnValue != null) this.noteTx(id, "release", r.hash, milestoneIndex);
      else if (settled) void this.settlement.follow(id, milestoneIndex);
      this.stateCache = null;
      return { studioBps, settled, txHash: r.hash, tx: txInfo(r) };
    });
  }

  /** Permissionless `settle_lapsed_dispute`: nobody decided in time, so the split the invoice names applies. */
  async settleLapsedDispute(id: number) {
    await this.readInvoice(id);
    const disputed = (await this.readReview(id))?.findIndex((m) => m.disputed) ?? -1;
    const r = await this.callEscrow("settle_lapsed_dispute", [scv.u64(id)]);
    const receipt = (r.returnValue ?? null) as MilestoneReceiptJson | null;
    if (receipt) this.noteTx(id, "release", r.hash, receipt.milestone_index);
    else if (disputed >= 0) void this.settlement.follow(id, disputed);
    this.stateCache = null;
    return { txHash: r.hash, tx: txInfo(r), receipt };
  }

  /**
   * Once a delivered milestone's 7-day review window has passed without a
   * dispute, the relayer submits the payout (0 XLM for the contractor). A
   * locked file is opened first; its payout follows after the check time.
   */
  async claimMilestone(id: number, milestoneIndex: number) {
    await this.readInvoice(id);
    if ((await this.readReview(id))?.[milestoneIndex]?.key_hash) {
      const r = await this.settlement.claim(id, milestoneIndex);
      return { txHash: r.hash, tx: txInfo(r), receipt: null };
    }
    const r = await this.callEscrow("claim_milestone_after_review", [scv.u64(id), scv.u32(milestoneIndex)]);
    this.noteTx(id, "release", r.hash, milestoneIndex);
    this.stateCache = null;
    return { txHash: r.hash, tx: txInfo(r), receipt: r.returnValue };
  }

  async submitPrepared(requestId: string, sigJson: WebAuthnSigDataJson | WalletSigJson) {
    this.purgePending();
    const p = this.pending.get(requestId);
    if (!p) throw new HttpError(404, "unknown or expired request id", "RequestExpired");
    if (!GENERIC_ACTIONS.has(p.action)) {
      throw new HttpError(409, `request id ${requestId} was issued for ${p.action}; submit it to /api/invoices/${p.action === "create" ? "submit-create" : `${p.invoiceId}/submit-cancel`}`, "PrepareMismatch");
    }
    const wallet = "walletSignatureBase64" in sigJson;
    if (wallet !== StrKey.isValidEd25519PublicKey(p.signer)) {
      throw new HttpError(400, `${p.signer} signs with ${wallet ? "a passkey assertion" : "walletSignatureBase64 from its wallet"}`, "SignatureKindMismatch");
    }
    let sig: ExternalSignature;
    if (wallet) {
      const ed25519Signature = new Uint8Array(Buffer.from(sigJson.walletSignatureBase64, "base64"));
      if (!Keypair.fromPublicKey(p.signer).verify(p.invocation.payload, ed25519Signature)) {
        throw new HttpError(400, `the wallet signature is not from ${p.signer}; select that account in the wallet and sign again`, "SignatureMismatch");
      }
      sig = { ed25519Signature };
    } else {
      sig = sigDataFromJson(sigJson);
    }
    this.pending.delete(requestId);
    const r = await this.complete(p, sig);
    if (p.action === "fund") this.noteTx(p.invoiceId, "funding", r.hash);
    else if ((p.action === "release" || p.action === "resolve" || p.action === "offer") && p.milestoneIndex !== undefined) {
      // A payout returns its receipt. Without one the money may be set aside for a locked file.
      if (r.returnValue) this.noteTx(p.invoiceId, "release", r.hash, p.milestoneIndex);
      else void this.settlement.follow(p.invoiceId, p.milestoneIndex);
    }
    this.stateCache = null;
    return { action: p.action, signedBy: wallet ? ("wallet" as const) : ("passkey" as const), txHash: r.hash, tx: txInfo(r), result: r.returnValue };
  }

  async releaseDemo(id: number, milestoneIndex: number) {
    const inv = await this.readInvoice(id);
    let signers: Record<string, AuthSigner>;
    if (inv.payer && inv.payer === this.external.publicKey()) {
      // Paid by the server-held external wallet through the SEP-0007 demo.
      signers = { [inv.payer]: this.external };
    } else {
      const demo = await this.ensureDemoPayer();
      if (inv.payer !== demo.account) {
        throw new HttpError(409, `invoice ${id} payer is ${inv.payer ?? "unset"}, not the demo payer; release with that passkey`, "Unauthorized");
      }
      signers = { [demo.account]: this.passkeySigner(demo.passkey) };
    }
    await this.assertFileHere(id, milestoneIndex);
    const secret = randomBytes(32);
    const r = await this.relay(this.escrowId(), "release_milestone", this.approval(id, milestoneIndex, createHash("sha256").update(secret).digest("hex")), signers);
    this.stateCache = null;
    if (r.returnValue == null) {
      // A locked file. This server signs for the demo payer, so it also opens and checks the file for it.
      await this.settlement.follow(id, milestoneIndex);
      if ((await this.readReview(id))?.[milestoneIndex]?.opened_at === "0") {
        // Only the studio has the key, and it goes to the visitor's device, which checks the file and pays with the secret.
        return { txHash: r.hash, tx: txInfo(r), receipt: null, awarded: true, confirmSecret: secret.toString("hex") };
      }
      const bad = await this.settlement.inspect(id, milestoneIndex);
      if (bad) return { ...(await this.proveBadPiece(id, milestoneIndex, bad)), receipt: null };
      return this.settleDelivery(id, milestoneIndex, secret.toString("hex"));
    }
    this.noteTx(id, "release", r.hash, milestoneIndex);
    return { txHash: r.hash, tx: txInfo(r), receipt: r.returnValue };
  }
}
