/**
 * Live Soroban client for Paidmark.
 *
 * Custom-account invocations use a 2-pass simulation:
 * 1. Pass 1 (recording mode) discovers the footprint and the authorization
 *    entries each address must sign.
 * 2. Each entry is signed: `G...` entries with an ed25519 keypair, passkey
 *    smart-account entries with a WebAuthn assertion whose challenge is the
 *    entry's authorization payload (`authorizeEntry` callback returning
 *    `{ signatureScVal }`).
 * 3. Pass 2 (enforcing mode, signed entries attached) executes
 *    `__check_auth` so CPU, memory and footprint are metered exactly.
 *
 * Gasless sponsorship wraps the signed inner transaction in a
 * `FeeBumpTransaction` whose fee source is the sponsor, so passkey users
 * hold 0 XLM and pay 0 fees.
 */
import {
  Account,
  MuxedAccount,
  Address,
  Keypair,
  Operation,
  TransactionBuilder,
  authorizeEntry,
  buildWithDelegatesEntry,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
  type FeeBumpTransaction,
  type Transaction,
} from "@stellar/stellar-sdk";
import { bytesEqual, bytesToHex } from "./bytes.js";
import { STELLAR_TESTNET } from "./proof-check.js";
import { PaidmarkContractError, toError } from "./errors.js";
import { confirmSigned, sendAndConfirm, sendSigned, TransactionFailedError, withRpcRetry } from "./rpc-retry.js";
import type { WebAuthnSigData } from "./webauthn.js";

export const TESTNET = {
  network: "testnet",
  ...STELLAR_TESTNET,
  nativeSac: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  usdcSac: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  eurcSac: "CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ",
  reflectorOracle: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
  reflectorOracleMainnet: "CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN",
  explorer: "https://stellar.expert/explorer/testnet",
} as const;

export const explorerTx = (hash: string): string => `${TESTNET.explorer}/tx/${hash}`;
export const explorerContract = (id: string): string => `${TESTNET.explorer}/contract/${id}`;
export const explorerAccount = (id: string): string => `${TESTNET.explorer}/account/${id}`;

/** Signs a 32-byte Soroban authorization payload with a passkey. */
export interface PasskeyAuthSigner {
  kind: "passkey";
  sign(payload: Uint8Array): Promise<WebAuthnSigData>;
}

/**
 * CAP-71 delegated signers for a smart account. The account's own
 * signature stays `scvVoid`; each delegate (a `G...` ed25519 key) signs the
 * shared address-bound payload, and the account's `__check_auth` decides
 * whether to `delegate_auth` to them. Paidmark passkey accounts accept only
 * their registered guardian, and only for `propose_recovery`.
 */
export interface DelegatesAuthSigner {
  kind: "delegates";
  delegates: Keypair[];
}

export type AuthSigner = Keypair | PasskeyAuthSigner | DelegatesAuthSigner;

/**
 * Wraps an `ADDRESS` / `ADDRESS_V2` entry (as returned by simulation) into a
 * `SOROBAN_CREDENTIALS_ADDRESS_WITH_DELEGATES` entry and signs every
 * delegate node with its keypair. The top-level signature stays void.
 */
export async function authorizeWithDelegates(
  entry: xdr.SorobanAuthorizationEntry,
  delegates: Keypair[],
  validUntil: number,
  networkPassphrase: string,
): Promise<xdr.SorobanAuthorizationEntry> {
  if (delegates.length === 0) throw new Error("at least one delegate signer is required");
  let wrapped = buildWithDelegatesEntry({
    entry,
    validUntilLedgerSeq: validUntil,
    delegates: delegates.map((d) => ({ address: d.publicKey() })),
  });
  for (const d of delegates) {
    wrapped = await authorizeEntry(wrapped, d, validUntil, networkPassphrase, d.publicKey());
  }
  return wrapped;
}

/* ------------------------------------------------------------------ */
/* ScVal builders                                                      */
/* ------------------------------------------------------------------ */

export interface AccountRulesInput {
  /** May propose another passkey, nothing else. */
  guardian: string | null;
  /** How long the owner can stop such a proposal. */
  recoveryDelaySecs: number;
  /** The website the account is pinned to. */
  rpIdHash: Uint8Array | null;
  /** Whether every signature needs a fingerprint, a face or a PIN. */
  requireVerification: boolean;
}

export const scv = {
  u32: (v: number): xdr.ScVal => nativeToScVal(v, { type: "u32" }),
  u64: (v: number | bigint | string): xdr.ScVal => nativeToScVal(BigInt(v), { type: "u64" }),
  i128: (v: number | bigint | string): xdr.ScVal => nativeToScVal(BigInt(v), { type: "i128" }),
  u256: (v: bigint | string): xdr.ScVal => nativeToScVal(BigInt(v), { type: "u256" }),
  symbol: (v: string): xdr.ScVal => nativeToScVal(v, { type: "symbol" }),
  string: (v: string): xdr.ScVal => nativeToScVal(v, { type: "string" }),
  bool: (v: boolean): xdr.ScVal => xdr.ScVal.scvBool(v),
  bytes: (v: Uint8Array): xdr.ScVal => nativeToScVal(v, { type: "bytes" }),
  address: (v: string): xdr.ScVal => new Address(v).toScVal(),
  /** `M...` form of a classic account: the id reaches the receiver as `to_muxed_id` in the transfer event. */
  muxedAccount: (account: string, id: string): xdr.ScVal => new Address(new MuxedAccount(new Account(account, "0"), id).accountId()).toScVal(),
  void: (): xdr.ScVal => xdr.ScVal.scvVoid(),
  option: (v: xdr.ScVal | null | undefined): xdr.ScVal => v ?? xdr.ScVal.scvVoid(),
  vec: (items: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec(items),
  /** A `#[contracttype]` struct: symbol-keyed map with keys sorted. */
  struct: (fields: Record<string, xdr.ScVal>): xdr.ScVal =>
    xdr.ScVal.scvMap(
      Object.keys(fields)
        .sort()
        .map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k]! })),
    ),
  /** `AccountRules` of a new passkey account. They are part of its address, so nobody can open it with others. */
  accountRules: (r: AccountRulesInput): xdr.ScVal =>
    scv.struct({
      guardian: scv.option(r.guardian ? scv.address(r.guardian) : null),
      recovery_delay_secs: scv.u32(r.recoveryDelaySecs),
      rp_id_hash: scv.option(r.rpIdHash ? scv.bytes(r.rpIdHash) : null),
      require_verification: scv.bool(r.requireVerification),
    }),
  /** A unit-variant `#[contracttype]` enum value, for example `Other(Symbol)`. */
  enumVariant: (name: string, value?: xdr.ScVal): xdr.ScVal =>
    xdr.ScVal.scvVec(value ? [xdr.ScVal.scvSymbol(name), value] : [xdr.ScVal.scvSymbol(name)]),
};

/** `WebAuthnSigData` as the contract's struct ScVal. */
export function buildWebAuthnSigScVal(sig: WebAuthnSigData): xdr.ScVal {
  if (sig.signature.length !== 64) throw new Error("signature must be 64 bytes");
  return scv.struct({
    authenticator_data: scv.bytes(sig.authenticatorData),
    client_data_json: scv.bytes(sig.clientDataJson),
    signature: scv.bytes(sig.signature),
  });
}

/** Converts `scValToNative` output into JSON-safe values. */
export function toJsonSafe(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Uint8Array) return bytesToHex(v);
  if (Array.isArray(v)) {
    // Unit-variant enums decode as a 1-element array holding the name.
    if (v.length === 1 && typeof v[0] === "string" && /^[A-Z][A-Za-z]*$/.test(v[0])) return v[0];
    return v.map(toJsonSafe);
  }
  if (v instanceof Map) {
    const o: Record<string, unknown> = {};
    for (const [k, val] of v) o[String(k)] = toJsonSafe(val);
    return o;
  }
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) o[k] = toJsonSafe(val);
    return o;
  }
  return v ?? null;
}

export function scValToJson(v: xdr.ScVal | undefined): unknown {
  return v === undefined ? null : toJsonSafe(scValToNative(v));
}

/* ------------------------------------------------------------------ */
/* Simulation helpers                                                  */
/* ------------------------------------------------------------------ */

type SimSuccess = rpc.Api.SimulateTransactionSuccessResponse;

export function simInstructions(sim: SimSuccess): number {
  const wire = sim.transactionData.build().toXdrObject() as unknown as {
    resources: { instructions: number };
  };
  return Number(wire.resources.instructions);
}

export function simResourceFee(sim: SimSuccess): number {
  return Number(sim.minResourceFee);
}

function credentialAddress(entry: xdr.SorobanAuthorizationEntry): string | null {
  const c = entry.credentials as unknown as {
    type: string;
    address?: { address: xdr.ScAddress };
    addressV2?: { address: xdr.ScAddress };
    addressWithDelegates?: { addressCredentials: { address: xdr.ScAddress } };
  };
  const sc =
    c.address?.address ?? c.addressV2?.address ?? c.addressWithDelegates?.addressCredentials.address ?? null;
  return sc ? Address.fromScAddress(sc).toString() : null;
}

export interface InvokeOptions {
  source: Keypair;
  contractId: string;
  method: string;
  args: xdr.ScVal[];
  /** Signers for address-credential auth entries, keyed by address. */
  signers?: Record<string, AuthSigner>;
  /** Wrap in a FeeBumpTransaction paid by this sponsor. */
  feeBump?: Keypair;
  /** Auth entry validity window in ledgers. */
  validForLedgers?: number;
}

export interface InvokeResult {
  hash: string;
  ledger: number;
  returnValue: unknown;
  cpuInstructions: number;
  recordingCpuInstructions: number;
  checkAuthCpuInstructions: number;
  resourceFeeStroops: number;
  feeChargedStroops: number | null;
  feeBumped: boolean;
  feeSource: string;
  innerSource: string;
  signedAuthEntries: number;
  passkeyAuthEntries: number;
  explorerUrl: string;
}

/** State held between `prepareInvoke` and `completeInvoke` (external signing). */
export interface PendingInvocation {
  opts: Omit<InvokeOptions, "signers">;
  sequence: string;
  entries: xdr.SorobanAuthorizationEntry[];
  signerIndex: number;
  signerAddress: string;
  validUntil: number;
  /** What the signer signs: `sha256(preimageXdr)`. */
  payload: Uint8Array;
  /** Base64 `HashIdPreimage`, the form a wallet's `signAuthEntry` (SEP-43) takes. */
  preimageXdr: string;
  recordingCpuInstructions: number;
  createdAt: number;
}

/** A transfer to sign now and submit when the holder has the money. */
export interface PreparedTransfer {
  entryXdr: string;
  /** What the holder's passkey signs. */
  payload: Uint8Array;
  validUntil: number;
}

const transferArgs = (p: { from: string; to: string; amount: bigint }): xdr.ScVal[] => [scv.address(p.from), scv.address(p.to), scv.i128(p.amount)];

/** The answer to a `PendingInvocation`: a passkey assertion, or the signature of a classic `G...` account. */
export type ExternalSignature = WebAuthnSigData | { ed25519Signature: Uint8Array };

/**
 * The RPC client throws JSON-RPC error bodies (`{ code, message }`) as plain
 * objects; rethrow them as `Error`s so callers never print `[object Object]`.
 */
/** The most keys one getLedgerEntries request takes. */
const STORED_PER_READ = 200;

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw e instanceof PaidmarkContractError ? e : toError(e);
  }
}

export class PaidmarkStellar {
  readonly server: rpc.Server;
  readonly networkPassphrase: string;
  readonly readSource: string;
  /** The protocol version stays the same for months, so it is read once. */
  private network: Promise<rpc.Api.GetNetworkResponse> | null = null;

  constructor(opts: { rpcUrl?: string; networkPassphrase?: string; readSource?: string } = {}) {
    this.server = withRpcRetry(new rpc.Server(opts.rpcUrl ?? TESTNET.rpcUrl));
    this.networkPassphrase = opts.networkPassphrase ?? TESTNET.networkPassphrase;
    this.readSource = opts.readSource ?? "GBS4CXNTZZC2IUN64LUMTPNZMUDAQBCA3ETK5NATSYVMV4YZYTUIXA2M";
  }

  private build(source: string, sequence: string, op: xdr.Operation): Transaction {
    return new TransactionBuilder(new Account(source, sequence), {
      fee: "100",
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(op)
      .setTimeout(120)
      .build();
  }

  private async sequenceOf(publicKey: string): Promise<string> {
    return (await this.server.getAccount(publicKey)).sequenceNumber();
  }

  private async simulate(tx: Transaction): Promise<SimSuccess> {
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new PaidmarkContractError(sim.error, contractFailure(sim.events)?.raisedBy);
    if (rpc.Api.isSimulationRestore(sim)) throw new Error("ledger entries are archived and need a restore");
    return sim as SimSuccess;
  }

  async latestLedger(): Promise<{ sequence: number; protocolVersion: number }> {
    this.network ??= guard(() => this.server.getNetwork()).catch((e: unknown) => {
      this.network = null;
      throw e;
    });
    const [l, n] = await Promise.all([guard(() => this.server.getLatestLedger()), this.network]);
    return { sequence: l.sequence, protocolVersion: Number(n.protocolVersion) };
  }

  /** Read-only simulation. Costs nothing and submits nothing. */
  async read<T = unknown>(
    contractId: string,
    method: string,
    args: xdr.ScVal[] = [],
  ): Promise<{ value: T; cpuInstructions: number; latestLedger: number }> {
    const op = Operation.invokeContractFunction({ contract: contractId, function: method, args });
    const sim = await guard(() => this.simulate(this.build(this.readSource, "0", op)));
    return {
      value: scValToJson(sim.result?.retval) as T,
      cpuInstructions: simInstructions(sim),
      latestLedger: sim.latestLedger,
    };
  }

  /**
   * Persistent storage of a contract, read directly: up to 200 entries per
   * request, where a contract call returns one. Null where nothing is stored.
   */
  async readStored<T = unknown>(contractId: string, keys: xdr.ScVal[]): Promise<(T | null)[]> {
    const contract = new Address(contractId).toScAddress();
    const ledgerKeys = keys.map((key) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key, durability: xdr.ContractDataDurability.persistent })));
    const found = new Map<string, T>();
    for (let i = 0; i < ledgerKeys.length; i += STORED_PER_READ) {
      const { entries } = await guard(() => this.server.getLedgerEntries(...ledgerKeys.slice(i, i + STORED_PER_READ)));
      for (const e of entries) if (e.val.type === "contractData") found.set(e.key.toXDR("base64"), scValToJson(e.val.contractData.val) as T);
    }
    return ledgerKeys.map((k) => found.get(k.toXDR("base64")) ?? null);
  }

  private async signEntries(
    entries: xdr.SorobanAuthorizationEntry[],
    signers: Record<string, AuthSigner>,
    source: Keypair,
    validUntil: number,
  ): Promise<{ entries: xdr.SorobanAuthorizationEntry[]; signed: number; passkey: number }> {
    const out: xdr.SorobanAuthorizationEntry[] = [];
    let signed = 0;
    let passkey = 0;
    for (const entry of entries) {
      const addr = credentialAddress(entry);
      if (addr === null) {
        out.push(entry);
        continue;
      }
      const signer = signers[addr] ?? (addr === source.publicKey() ? source : undefined);
      if (!signer) throw new Error(`no signer for auth entry of ${addr}`);
      if (signer instanceof Keypair) {
        out.push(await authorizeEntry(entry, signer, validUntil, this.networkPassphrase));
      } else if (signer.kind === "delegates") {
        out.push(await authorizeWithDelegates(entry, signer.delegates, validUntil, this.networkPassphrase));
      } else {
        out.push(
          await authorizeEntry(
            entry,
            async (_preimage: unknown, payload: Uint8Array) => ({
              signatureScVal: buildWebAuthnSigScVal(await signer.sign(Uint8Array.from(payload))),
            }),
            validUntil,
            this.networkPassphrase,
          ),
        );
        passkey++;
      }
      signed++;
    }
    return { entries: out, signed, passkey };
  }

  private async finalize(
    opts: Omit<InvokeOptions, "signers">,
    sequence: string | Promise<string>,
    entries: xdr.SorobanAuthorizationEntry[],
    signedCount: number,
    passkeyCount: number,
    recordingCpu: number,
    pass1: SimSuccess | null,
  ): Promise<InvokeResult> {
    const src = opts.source.publicKey();
    let tx: Transaction;
    let enforcingSim: SimSuccess;
    if (signedCount > 0 || !pass1) {
      const op = Operation.invokeContractFunction({
        contract: opts.contractId,
        function: opts.method,
        args: opts.args,
        auth: entries,
      });
      const [seq, sim] = await Promise.all([sequence, this.simulate(this.build(src, "0", op))]);
      enforcingSim = sim;
      tx = rpc.assembleTransaction(this.build(src, seq, op), sim).build();
    } else {
      const op = Operation.invokeContractFunction({
        contract: opts.contractId,
        function: opts.method,
        args: opts.args,
        auth: entries,
      });
      enforcingSim = pass1;
      tx = rpc.assembleTransaction(this.build(src, await sequence, op), pass1).build();
    }
    tx.sign(opts.source);
    let envelope: Transaction | FeeBumpTransaction = tx;
    if (opts.feeBump) {
      const fb = TransactionBuilder.buildFeeBumpTransaction(opts.feeBump, tx.fee, tx, this.networkPassphrase);
      fb.sign(opts.feeBump);
      envelope = fb;
    }
    const sent = await sendSigned(this.server, envelope);
    const final = await confirmSigned(this.server, envelope);
    if (final.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      const failure = final.status === rpc.Api.GetTransactionStatus.FAILED ? contractFailure(final.diagnosticEventsXdr ?? []) : null;
      if (failure === null && final.status === rpc.Api.GetTransactionStatus.FAILED) throw new TransactionFailedError(sent.hash);
      const message = `transaction ${sent.hash} failed with status ${final.status}`;
      // The state may change between simulation and ledger (a price update, a competing payment).
      throw failure === null ? new Error(message) : new PaidmarkContractError(`${message}: Error(Contract, #${failure.code})`, failure.raisedBy);
    }
    const ok = final as rpc.Api.GetSuccessfulTransactionResponse;
    const cpu = simInstructions(enforcingSim);
    return {
      hash: sent.hash,
      ledger: ok.ledger,
      returnValue: scValToJson(ok.returnValue),
      cpuInstructions: cpu,
      recordingCpuInstructions: recordingCpu,
      checkAuthCpuInstructions: passkeyCount > 0 ? Math.max(0, cpu - recordingCpu) : 0,
      resourceFeeStroops: simResourceFee(enforcingSim),
      feeChargedStroops: Number(ok.resultXdr.feeCharged),
      feeBumped: Boolean(opts.feeBump),
      feeSource: opts.feeBump ? opts.feeBump.publicKey() : src,
      innerSource: src,
      signedAuthEntries: signedCount,
      passkeyAuthEntries: passkeyCount,
      explorerUrl: explorerTx(sent.hash),
    };
  }

  /** Builds, signs (2-pass for custom accounts), optionally fee-bumps and submits. */
  invoke(opts: InvokeOptions): Promise<InvokeResult> {
    return guard(() => this.invokeInner(opts));
  }

  private async invokeInner(opts: InvokeOptions): Promise<InvokeResult> {
    const src = opts.source.publicKey();
    const op = Operation.invokeContractFunction({ contract: opts.contractId, function: opts.method, args: opts.args });
    // Simulation ignores the sequence number, so both reads can run at once.
    const [sequence, pass1] = await Promise.all([this.sequenceOf(src), this.simulate(this.build(src, "0", op))]);
    const recordingCpu = simInstructions(pass1);
    const validUntil = pass1.latestLedger + (opts.validForLedgers ?? 100);
    const { entries, signed, passkey } = await this.signEntries(
      pass1.result?.auth ?? [],
      opts.signers ?? {},
      opts.source,
      validUntil,
    );
    return this.finalize(opts, sequence, entries, signed, passkey, recordingCpu, pass1);
  }

  /**
   * First half of an externally signed invocation: returns the 32-byte
   * payload a passkey signs as its WebAuthn challenge, and the preimage a
   * wallet extension signs for a classic account.
   */
  prepareInvoke(
    opts: Omit<InvokeOptions, "signers">,
    signerAddress: string,
    otherSigners: Record<string, AuthSigner> = {},
  ): Promise<PendingInvocation> {
    return guard(() => this.prepareInner(opts, signerAddress, otherSigners));
  }

  private async prepareInner(
    opts: Omit<InvokeOptions, "signers">,
    signerAddress: string,
    otherSigners: Record<string, AuthSigner>,
  ): Promise<PendingInvocation> {
    const src = opts.source.publicKey();
    const op = Operation.invokeContractFunction({ contract: opts.contractId, function: opts.method, args: opts.args });
    // Simulation ignores the sequence number, so both reads can run at once.
    const [sequence, pass1] = await Promise.all([this.sequenceOf(src), this.simulate(this.build(src, "0", op))]);
    const validUntil = pass1.latestLedger + (opts.validForLedgers ?? 100);
    const raw = pass1.result?.auth ?? [];
    const signerIndex = raw.findIndex((e) => credentialAddress(e) === signerAddress);
    if (signerIndex < 0) throw new Error(`simulation produced no auth entry for ${signerAddress}`);
    let payload: Uint8Array | null = null;
    let preimageXdr = "";
    await authorizeEntry(
      raw[signerIndex]!,
      async (preimage: xdr.HashIdPreimage, p: Uint8Array) => {
        payload = Uint8Array.from(p);
        preimageXdr = preimage.toXdr("base64");
        return { signatureScVal: xdr.ScVal.scvVoid() };
      },
      validUntil,
      this.networkPassphrase,
    );
    if (!payload) throw new Error("could not compute authorization payload");
    const entries: xdr.SorobanAuthorizationEntry[] = [];
    for (let i = 0; i < raw.length; i++) {
      if (i === signerIndex) {
        entries.push(raw[i]!);
        continue;
      }
      const signedPart = await this.signEntries([raw[i]!], otherSigners, opts.source, validUntil);
      entries.push(signedPart.entries[0]!);
    }
    return {
      opts,
      sequence,
      entries,
      signerIndex,
      signerAddress,
      validUntil,
      payload,
      preimageXdr,
      recordingCpuInstructions: simInstructions(pass1),
      createdAt: Date.now(),
    };
  }

  /** Second half: attaches the passkey assertion and submits. `source` may carry the transaction in place of the account that prepared it. */
  completeInvoke(pending: PendingInvocation, sig: ExternalSignature, source: Keypair = pending.opts.source): Promise<InvokeResult> {
    return guard(() => this.completeInner(pending, sig, source));
  }

  private async completeInner(pending: PendingInvocation, sig: ExternalSignature, source: Keypair): Promise<InvokeResult> {
    const wallet = "ed25519Signature" in sig;
    const entries = [...pending.entries];
    entries[pending.signerIndex] = await authorizeEntry(
      pending.entries[pending.signerIndex]!,
      async (_preimage: unknown, p: Uint8Array) => {
        if (!bytesEqual(Uint8Array.from(p), pending.payload)) throw new Error("authorization payload changed");
        // `authorizeEntry` verifies an Ed25519 signature against the account before it uses it.
        return wallet ? { signature: sig.ed25519Signature, publicKey: pending.signerAddress } : { signatureScVal: buildWebAuthnSigScVal(sig) };
      },
      pending.validUntil,
      this.networkPassphrase,
    );
    const signedCount = entries.filter((e) => credentialAddress(e) !== null).length;
    // Auth signatures bind the nonce and expiry, not the tx sequence, so a
    // fresh sequence keeps the relayer usable between prepare and submit.
    return this.finalize({ ...pending.opts, source }, this.sequenceOf(source.publicKey()), entries, signedCount, wallet ? 0 : 1, pending.recordingCpuInstructions, null);
  }

  /**
   * A token transfer its holder can sign before the money is there. A
   * simulation would fail on the missing balance, so the authorization entry is
   * built here: this token, `from`, `to` and `amount`, nothing else.
   */
  async prepareTransfer(p: { tokenId: string; from: string; to: string; amount: bigint; validForLedgers: number }): Promise<PreparedTransfer> {
    const validUntil = (await this.latestLedger()).sequence + p.validForLedgers;
    const nonce = new DataView(crypto.getRandomValues(new Uint8Array(8)).buffer).getBigInt64(0);
    const entry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: new Address(p.from).toScAddress(),
          nonce,
          signatureExpirationLedger: validUntil,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(p.tokenId).toScAddress(),
            functionName: "transfer",
            args: transferArgs(p),
          }),
        ),
        subInvocations: [],
      }),
    });
    let payload: Uint8Array | null = null;
    await authorizeEntry(
      entry,
      async (_preimage: unknown, x: Uint8Array) => {
        payload = Uint8Array.from(x);
        return { signatureScVal: xdr.ScVal.scvVoid() };
      },
      validUntil,
      this.networkPassphrase,
    );
    return { entryXdr: entry.toXdr("base64"), payload: payload!, validUntil };
  }

  /** Attaches the passkey assertion to a prepared transfer. */
  async signTransfer(entryXdr: string, validUntil: number, payload: Uint8Array, sig: WebAuthnSigData): Promise<string> {
    const signed = await authorizeEntry(
      xdr.SorobanAuthorizationEntry.fromXdr(entryXdr, "base64"),
      async (_preimage: unknown, x: Uint8Array) => {
        if (!bytesEqual(Uint8Array.from(x), payload)) throw new Error("authorization payload changed");
        return { signatureScVal: buildWebAuthnSigScVal(sig) };
      },
      validUntil,
      this.networkPassphrase,
    );
    return signed.toXdr("base64");
  }

  /** Submits a transfer its holder signed earlier; `source` and `feeBump` pay the fee. */
  submitTransfer(p: { tokenId: string; from: string; to: string; amount: bigint; source: Keypair; feeBump?: Keypair }, signedEntryXdr: string): Promise<InvokeResult> {
    const opts = { source: p.source, feeBump: p.feeBump, contractId: p.tokenId, method: "transfer", args: transferArgs(p) };
    const entry = xdr.SorobanAuthorizationEntry.fromXdr(signedEntryXdr, "base64");
    return guard(() => this.finalize(opts, this.sequenceOf(p.source.publicKey()), [entry], 1, 0, 0, null));
  }

  /** Token balance via a read-only SAC `balance` simulation. */
  async tokenBalance(tokenId: string, holder: string): Promise<bigint> {
    const r = await this.read<string>(tokenId, "balance", [scv.address(holder)]);
    return BigInt(r.value ?? "0");
  }

  /** Classic payment-free SAC transfer signed by `from`. */
  async transfer(tokenId: string, from: Keypair, to: string, amount: bigint, feeBump?: Keypair): Promise<InvokeResult> {
    return this.invoke({
      source: from,
      contractId: tokenId,
      method: "transfer",
      args: [scv.address(from.publicKey()), scv.address(to), scv.i128(amount)],
      feeBump,
    });
  }
}

/** Funds a Testnet account through Friendbot. */
export async function friendbotFund(publicKey: string): Promise<void> {
  const res = await fetch(`${TESTNET.friendbotUrl}?addr=${encodeURIComponent(publicKey)}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    const body = await res.text();
    if (!/createAccountAlreadyExist|already funded/i.test(body)) {
      throw new Error(`friendbot failed for ${publicKey}: ${res.status}`);
    }
  }
}

/** Native XLM balance of a classic `G...` account in stroops, from Horizon. Null when Horizon says that it does not exist; an outage throws. */
export async function nativeBalanceStroops(publicKey: string, horizonUrl: string = TESTNET.horizonUrl): Promise<bigint | null> {
  const res = await fetch(`${horizonUrl}/accounts/${publicKey}`, { signal: AbortSignal.timeout(10_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Horizon answered HTTP ${res.status}`);
  const j = (await res.json()) as { balances?: { asset_type: string; balance: string }[] };
  const native = j.balances?.find((b) => b.asset_type === "native")?.balance;
  if (!native) return null;
  const [whole, frac = ""] = native.split(".");
  return BigInt(whole!) * 10_000_000n + BigInt((frac + "0000000").slice(0, 7));
}

/**
 * Testnet only. Friendbot only funds new accounts, so this funds a fresh
 * throwaway keypair and merges it into `destination` (an existing `G...`
 * account), adding about 10,000 Testnet XLM.
 */
export async function friendbotMergeInto(chain: PaidmarkStellar, destination: string): Promise<{ hash: string; via: string }> {
  const tmp = Keypair.random();
  await friendbotFund(tmp.publicKey());
  const account = await guard(() => chain.server.getAccount(tmp.publicKey()));
  const tx = new TransactionBuilder(account, { fee: "1000", networkPassphrase: chain.networkPassphrase })
    .addOperation(Operation.accountMerge({ destination }))
    .setTimeout(120)
    .build();
  tx.sign(tmp);
  const hash = await guard(() => sendAndConfirm(chain.server, tx));
  return { hash, via: tmp.publicKey() };
}

export interface XlmTopUpResult {
  holder: string;
  balanceBeforeStroops: bigint;
  balanceAfterStroops: bigint;
  /** SAC transfer from the sponsor, null when the holder already had enough. */
  topUpTxHash: string | null;
  /** Friendbot merge into the sponsor, null when the sponsor had enough. */
  sponsorRefill: { hash: string; via: string } | null;
}

/**
 * Testnet only. Keeps `holder` (any `G...` or `C...` address) at or above
 * `min` stroops of native XLM: when it is lower, the sponsor sends
 * `target - balance`. A sponsor that would drop under `sponsorFloor` is
 * first refilled with a Friendbot merge. `submit` serializes sponsor-sourced
 * transactions (pass the caller's mutex).
 */
export async function ensureXlmBalance(opts: {
  chain: PaidmarkStellar;
  sponsor: Keypair;
  holder: string;
  min: bigint;
  target: bigint;
  sponsorFloor?: bigint;
  horizonUrl?: string;
  submit?: <T>(fn: () => Promise<T>) => Promise<T>;
}): Promise<XlmTopUpResult> {
  const { chain, sponsor, holder } = opts;
  const before = await chain.tokenBalance(TESTNET.nativeSac, holder);
  if (before >= opts.min) {
    return { holder, balanceBeforeStroops: before, balanceAfterStroops: before, topUpTxHash: null, sponsorRefill: null };
  }
  const need = (opts.target > opts.min ? opts.target : opts.min) - before;
  const floor = opts.sponsorFloor ?? 1_000n * 10_000_000n;
  // An unknown balance is no reason for a refill: the transfer itself says when the money is short.
  const sponsorBal = await nativeBalanceStroops(sponsor.publicKey(), opts.horizonUrl).catch(() => null);
  const sponsorRefill = sponsorBal !== null && sponsorBal < need + floor ? await friendbotMergeInto(chain, sponsor.publicKey()) : null;
  const submit = opts.submit ?? (<T>(fn: () => Promise<T>) => fn());
  const r = await submit(() => chain.transfer(TESTNET.nativeSac, sponsor, holder, need));
  return { holder, balanceBeforeStroops: before, balanceAfterStroops: before + need, topUpTxHash: r.hash, sponsorRefill };
}

const TOKEN_CONTRACTS: readonly string[] = [TESTNET.nativeSac, TESTNET.usdcSac, TESTNET.eurcSac];

/**
 * The contract error that ended a call, read from its diagnostic events. An error climbs from the
 * contract that raised it to the one that was called, and each reports it once: the last code is the
 * one that counts, and the first contract of that run raised it. Errors before it were caught.
 */
export function contractFailure(events: readonly xdr.DiagnosticEvent[]): { code: number; raisedBy: "paidmark" | "token" } | null {
  const errors = events.flatMap((e) => {
    const { topics, data } = e.event.body.v0;
    const v = [...topics, data].find((x) => x.type === "scvError" && x.error.type === "sceContract");
    if (v?.type !== "scvError" || v.error.type !== "sceContract") return [];
    return [{ code: v.error.contractCode, contract: e.event.contractId ? Address.contract(e.event.contractId.value).toString() : null }];
  });
  let i = errors.length - 1;
  if (i < 0) return null;
  const { code } = errors[i]!;
  while (errors[i - 1]?.code === code) i--;
  const { contract } = errors[i]!;
  return { code, raisedBy: contract !== null && TOKEN_CONTRACTS.includes(contract) ? "token" : "paidmark" };
}
