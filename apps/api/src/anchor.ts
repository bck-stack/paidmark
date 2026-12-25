/**
 * SDF Test Anchor rail: SEP-45 web authentication for a `C...` passkey
 * account, then SEP-24 interactive USDC deposit and withdrawal.
 *
 * SEP-45 flow (stateless on this server):
 * 1. `challenge(account)` fetches the anchor's authorization entries, checks
 *    them (WEB_AUTH_CONTRACT_ID, `web_auth_verify`, account, home domain,
 *    server account, server signature) and returns the 32-byte Soroban
 *    authorization payload of the client entry. A passkey signs it as its
 *    WebAuthn challenge.
 * 2. `token(...)` rebuilds the same payload from the original entries,
 *    attaches the WebAuthn assertion as the client entry's signature and
 *    posts the entries to the anchor, which runs `web_auth_verify` and, with
 *    it, the passkey account's `__check_auth`. The anchor's answer (a JWT or
 *    its exact error) is returned as is; this server never stores or logs
 *    the token.
 */
import {
  Address,
  Keypair,
  authorizeEntry,
  TEST_ANCHOR_DOMAIN,
  bytesEqual,
  bytesToHex,
  buildWebAuthnSigScVal,
  errorMessage,
  parseAnchorToml,
  scValToNative,
  sep24AssetLimits,
  xdr,
  type AnchorToml,
  type Sep24Info,
  type Sep24Transaction,
  type WebAuthnSigData,
} from "@paidmark/sdk";
import { HttpError } from "./types.js";

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** `fetch` that gives up after 15 seconds, so a silent service cannot hold a visitor's request. */
export const limitedFetch: FetchLike = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });

/** Decodes SEP-45 `authorization_entries` (an XDR `SorobanAuthorizationEntry<>` array, base64). */
export function decodeAuthEntries(b64: string): xdr.SorobanAuthorizationEntry[] {
  return xdr.decodeArray(xdr.SorobanAuthorizationEntry, b64, "base64") as xdr.SorobanAuthorizationEntry[];
}

export function encodeAuthEntries(entries: xdr.SorobanAuthorizationEntry[]): string {
  return xdr.encodeArray(xdr.SorobanAuthorizationEntry, entries, "base64") as unknown as string;
}

interface AddressCreds {
  address: unknown;
  nonce: bigint;
  signatureExpirationLedger: number;
  signature: xdr.ScVal;
}

function addressCreds(e: xdr.SorobanAuthorizationEntry): AddressCreds | null {
  const c = e.credentials as unknown as { type: string; address?: AddressCreds };
  return c.type === "sorobanCredentialsAddress" && c.address ? c.address : null;
}

function entryAddress(e: xdr.SorobanAuthorizationEntry): string | null {
  const a = addressCreds(e);
  return a ? Address.fromScAddress(a.address as never).toString() : null;
}

function text(v: unknown): string {
  if (typeof v === "string") return v;
  const b = (v as { bytes?: Uint8Array } | null)?.bytes;
  return b ? Buffer.from(b).toString("utf8") : String(v);
}

function entryArgs(e: xdr.SorobanAuthorizationEntry): { contract: string; fn: string; args: Record<string, string>; subInvocations: number } {
  const root = e.rootInvocation as unknown as {
    function: { type: string; contractFn?: { contractAddress: unknown; functionName: unknown; args: xdr.ScVal[] } };
    subInvocations: unknown[];
  };
  const inv = root.function.contractFn;
  if (!inv) return { contract: "", fn: "", args: {}, subInvocations: root.subInvocations.length };
  const map = (inv.args[0] ? scValToNative(inv.args[0]) : {}) as Record<string, unknown>;
  const args: Record<string, string> = {};
  for (const [k, v] of Object.entries(map ?? {})) args[k] = String(v);
  return { contract: Address.fromScAddress(inv.contractAddress as never).toString(), fn: text(inv.functionName), args, subInvocations: root.subInvocations.length };
}

/** The 32-byte payload an address entry signs when it expires at `validUntil`. */
export async function entryPayload(e: xdr.SorobanAuthorizationEntry, validUntil: number, networkPassphrase: string): Promise<Uint8Array> {
  let payload: Uint8Array | null = null;
  await authorizeEntry(
    e,
    async (_preimage: unknown, p: Uint8Array) => {
      payload = Uint8Array.from(p);
      return { signatureScVal: xdr.ScVal.scvVoid() } as never;
    },
    validUntil,
    networkPassphrase,
  );
  if (!payload) throw new HttpError(500, "could not compute the SEP-45 authorization payload", "AnchorChallengeInvalid");
  return payload;
}

/** True when an account entry carries a valid ed25519 signature of `signer` over its own payload. */
export async function verifyServerEntry(e: xdr.SorobanAuthorizationEntry, signer: string, networkPassphrase: string): Promise<boolean> {
  try {
    const a = addressCreds(e);
    if (!a) return false;
    const sig = scValToNative(a.signature) as { public_key?: Uint8Array; signature?: Uint8Array }[] | null;
    const s = Array.isArray(sig) ? sig[0] : null;
    if (!s?.public_key || !s.signature) return false;
    const kp = Keypair.fromPublicKey(signer);
    if (!bytesEqual(new Uint8Array(s.public_key), new Uint8Array(kp.rawPublicKey()))) return false;
    const payload = await entryPayload(e, a.signatureExpirationLedger, networkPassphrase);
    return kp.verify(Buffer.from(payload), Buffer.from(s.signature));
  } catch {
    return false;
  }
}

export interface AnchorInfo {
  domain: string;
  toml: AnchorToml;
  sep24: { assetCode: string; deposit: unknown; withdraw: unknown; fee: unknown } | null;
  sep24Error: string | null;
  fetchedAt: string;
}

export interface Sep45Challenge {
  account: string;
  homeDomain: string;
  authorizationEntries: string;
  networkPassphrase: string;
  /** Expiration ledger set on the client entry; pass it back to the token call. */
  validUntilLedger: number;
  challengeHex32: string;
  challengeBase64Url: string;
  serverAccount: string;
  serverSignatureValid: boolean;
  webAuthContractId: string;
  nonce: string;
}

export interface Sep45TokenResult {
  account: string;
  status: number;
  accepted: boolean;
  /** The anchor's JWT, returned only to the caller that signed the challenge. */
  token: string | null;
  anchorError: string | null;
}

export interface Sep24InteractiveResult {
  kind: "deposit" | "withdraw";
  assetCode: string;
  status: number;
  url: string | null;
  id: string | null;
  anchorError: string | null;
}

const TOML_TTL_MS = 10 * 60_000;

export class TestAnchor {
  private tomlCache: { at: number; value: AnchorToml } | null = null;

  constructor(
    private readonly fetchImpl: FetchLike = limitedFetch,
    readonly domain: string = TEST_ANCHOR_DOMAIN,
    private readonly networkPassphrase: string = "Test SDF Network ; September 2015",
  ) {}

  /** Reads from the anchor, a second time when the connection breaks or its gateway answers instead of it. */
  private async get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
    const once = async () => {
      const res = await this.fetchImpl(url, { headers: { accept: "application/json", ...headers } });
      return { status: res.status, body: await res.text() };
    };
    const first = await once().catch(() => null);
    if (first && ![502, 503, 504].includes(first.status)) return first;
    await new Promise((r) => setTimeout(r, 500));
    try {
      return await once();
    } catch (e) {
      throw new HttpError(502, `${this.domain} is unreachable: ${errorMessage(e)}`, "AnchorUnreachable");
    }
  }

  async toml(): Promise<AnchorToml> {
    if (this.tomlCache && Date.now() - this.tomlCache.at < TOML_TTL_MS) return this.tomlCache.value;
    const r = await this.get(`https://${this.domain}/.well-known/stellar.toml`, { accept: "text/plain" });
    if (r.status !== 200) throw new HttpError(502, `stellar.toml answered HTTP ${r.status}`, "AnchorUnreachable");
    const value = parseAnchorToml(r.body);
    if (!value.webAuthForContractsEndpoint || !value.webAuthContractId || !value.signingKey) {
      throw new HttpError(502, `${this.domain} stellar.toml has no SEP-45 WEB_AUTH_FOR_CONTRACTS_ENDPOINT`, "AnchorNoSep45");
    }
    this.tomlCache = { at: Date.now(), value };
    return value;
  }

  async info(assetCode = "USDC"): Promise<AnchorInfo> {
    const toml = await this.toml();
    let sep24: AnchorInfo["sep24"] = null;
    let sep24Error: string | null = null;
    if (toml.transferServerSep24) {
      const r = await this.get(`${toml.transferServerSep24}/info`);
      if (r.status === 200) {
        const info = JSON.parse(r.body) as Sep24Info;
        const limits = sep24AssetLimits(info, assetCode);
        sep24 = { assetCode, deposit: limits.deposit, withdraw: limits.withdraw, fee: info.fee ?? null };
      } else sep24Error = `HTTP ${r.status}: ${r.body.slice(0, 200)}`;
    }
    return { domain: this.domain, toml, sep24, sep24Error, fetchedAt: new Date().toISOString() };
  }

  /** Fetches and validates a SEP-45 challenge, returning the client payload to sign. */
  async challenge(account: string, latestLedger: number, validForLedgers = 120): Promise<Sep45Challenge> {
    const toml = await this.toml();
    const q = new URLSearchParams({ account, home_domain: this.domain });
    const r = await this.get(`${toml.webAuthForContractsEndpoint}?${q}`);
    if (r.status !== 200) throw new HttpError(502, `SEP-45 challenge answered HTTP ${r.status}: ${r.body.slice(0, 300)}`, "AnchorChallengeFailed");
    const body = JSON.parse(r.body) as { authorization_entries?: string; network_passphrase?: string };
    if (!body.authorization_entries) throw new HttpError(502, "SEP-45 challenge has no authorization_entries", "AnchorChallengeFailed");
    if (body.network_passphrase && body.network_passphrase !== this.networkPassphrase) {
      throw new HttpError(502, `anchor network passphrase ${body.network_passphrase} is not Testnet`, "AnchorChallengeInvalid");
    }
    const entries = decodeAuthEntries(body.authorization_entries);
    const { client, server, nonce } = this.validate(entries, account, toml);
    const validUntil = latestLedger + validForLedgers;
    const payload = await this.clientPayload(client, validUntil);
    return {
      account,
      homeDomain: this.domain,
      authorizationEntries: body.authorization_entries,
      networkPassphrase: this.networkPassphrase,
      validUntilLedger: validUntil,
      challengeHex32: bytesToHex(payload),
      challengeBase64Url: Buffer.from(payload).toString("base64url"),
      serverAccount: toml.signingKey!,
      serverSignatureValid: await verifyServerEntry(server, toml.signingKey!, this.networkPassphrase),
      webAuthContractId: toml.webAuthContractId!,
      nonce,
    };
  }

  /** Checks every entry against SEP-45 and returns the client and server entries. */
  validate(entries: xdr.SorobanAuthorizationEntry[], account: string, toml: AnchorToml): { client: xdr.SorobanAuthorizationEntry; server: xdr.SorobanAuthorizationEntry; nonce: string } {
    let nonce: string | null = null;
    let client: xdr.SorobanAuthorizationEntry | null = null;
    let server: xdr.SorobanAuthorizationEntry | null = null;
    for (const e of entries) {
      const a = entryArgs(e);
      const bad = (why: string) => new HttpError(502, `SEP-45 challenge rejected: ${why}`, "AnchorChallengeInvalid");
      if (a.contract !== toml.webAuthContractId) throw bad(`entry targets ${a.contract}, not WEB_AUTH_CONTRACT_ID`);
      if (a.fn !== "web_auth_verify") throw bad(`entry calls ${a.fn}, not web_auth_verify`);
      if (a.subInvocations) throw bad("entry has sub-invocations");
      if (a.args.account !== account) throw bad("account argument does not match");
      if (a.args.home_domain !== this.domain || a.args.web_auth_domain !== this.domain) throw bad("home or web auth domain does not match");
      if (a.args.web_auth_domain_account !== toml.signingKey) throw bad("web_auth_domain_account is not the anchor SIGNING_KEY");
      if (nonce !== null && a.args.nonce !== nonce) throw bad("nonce differs between entries");
      nonce = a.args.nonce ?? "";
      const who = entryAddress(e);
      if (who === account) client = e;
      else if (who === toml.signingKey) server = e;
    }
    if (!client || !server || nonce === null) throw new HttpError(502, "SEP-45 challenge lacks the client or server entry", "AnchorChallengeInvalid");
    return { client, server, nonce };
  }

  private clientPayload(entry: xdr.SorobanAuthorizationEntry, validUntil: number): Promise<Uint8Array> {
    return entryPayload(entry, validUntil, this.networkPassphrase);
  }

  /** Attaches a passkey assertion to the client entry and exchanges the entries for a JWT. */
  async token(account: string, authorizationEntries: string, validUntilLedger: number, sig: WebAuthnSigData, expectedChallengeHex?: string): Promise<Sep45TokenResult> {
    const toml = await this.toml();
    const entries = decodeAuthEntries(authorizationEntries);
    const { client } = this.validate(entries, account, toml);
    const payload = await this.clientPayload(client, validUntilLedger);
    if (expectedChallengeHex && bytesToHex(payload) !== expectedChallengeHex.toLowerCase()) {
      throw new HttpError(400, "the challenge does not match these authorization entries", "ChallengeMismatch");
    }
    const signed = await authorizeEntry(
      client,
      async (_preimage: unknown, p: Uint8Array) => {
        if (!bytesEqual(Uint8Array.from(p), payload)) throw new Error("authorization payload changed");
        return { signatureScVal: buildWebAuthnSigScVal(sig) } as never;
      },
      validUntilLedger,
      this.networkPassphrase,
    );
    const out = entries.map((e) => (e === client ? signed : e));
    let res;
    try {
      res = await this.fetchImpl(toml.webAuthForContractsEndpoint!, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ authorization_entries: encodeAuthEntries(out) }),
      });
    } catch (e) {
      throw new HttpError(502, `${this.domain} is unreachable: ${errorMessage(e)}`, "AnchorUnreachable");
    }
    const text = await res.text();
    let json: { token?: string; error?: string } = {};
    try {
      json = JSON.parse(text) as typeof json;
    } catch {
      /* non-JSON error body */
    }
    const token = res.status === 200 && typeof json.token === "string" ? json.token : null;
    return { account, status: res.status, accepted: token !== null, token, anchorError: token ? null : (json.error ?? text.slice(0, 400)) };
  }

  /** Current state of one SEP-24 transaction of the signed-in account. */
  async transaction(token: string, id: string): Promise<Sep24Transaction> {
    const toml = await this.toml();
    if (!toml.transferServerSep24) throw new HttpError(502, `${this.domain} has no TRANSFER_SERVER_SEP0024`, "AnchorNoSep24");
    const r = await this.get(`${toml.transferServerSep24}/transaction?id=${encodeURIComponent(id)}`, { authorization: `Bearer ${token}` });
    if (r.status !== 200) throw new HttpError(r.status === 404 ? 404 : 502, `${this.domain} answered HTTP ${r.status}: ${r.body.slice(0, 300)}`, "AnchorTransactionFailed");
    const tx = (JSON.parse(r.body) as { transaction?: Sep24Transaction }).transaction;
    if (!tx?.id || !tx.status) throw new HttpError(502, `${this.domain} returned no transaction`, "AnchorTransactionFailed");
    return tx;
  }

  /** Starts a SEP-24 interactive deposit or withdrawal with a SEP-45 JWT. */
  async interactive(kind: "deposit" | "withdraw", token: string, account: string, assetCode = "USDC", amount?: string): Promise<Sep24InteractiveResult> {
    const toml = await this.toml();
    if (!toml.transferServerSep24) throw new HttpError(502, `${this.domain} has no TRANSFER_SERVER_SEP0024`, "AnchorNoSep24");
    const body: Record<string, string> = { asset_code: assetCode, account, lang: "en" };
    if (amount) body.amount = amount;
    let res;
    try {
      res = await this.fetchImpl(`${toml.transferServerSep24}/transactions/${kind}/interactive`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    } catch (e) {
      throw new HttpError(502, `${this.domain} is unreachable: ${errorMessage(e)}`, "AnchorUnreachable");
    }
    const text = await res.text();
    let json: { url?: string; id?: string; error?: string } = {};
    try {
      json = JSON.parse(text) as typeof json;
    } catch {
      /* non-JSON error body */
    }
    const ok = res.status === 200 && typeof json.url === "string";
    return { kind, assetCode, status: res.status, url: ok ? json.url! : null, id: json.id ?? null, anchorError: ok ? null : (json.error ?? text.slice(0, 400)) };
  }
}
