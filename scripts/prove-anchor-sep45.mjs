#!/usr/bin/env node
/**
 * Live verification of the SDF Test Anchor rail on testanchor.stellar.org:
 *
 *   1. Fetches the live stellar.toml (SEP-1) and SEP-24 /info (USDC limits).
 *   2. Requests a real SEP-45 challenge for the demo payer's
 *      paidmark-passkey-account (C...), checks every entry (contract,
 *      web_auth_verify, account, domains, server account) and verifies the
 *      anchor's ed25519 signature.
 *   3. Signs the client entry's 32-byte authorization payload with the
 *      account's WebAuthn P-256 passkey and posts the entries back. The
 *      anchor runs web_auth_verify, which calls the passkey account's
 *      __check_auth; the exact answer (JWT accepted or the error) is recorded.
 *   4. With the JWT, starts SEP-24 interactive USDC deposit and withdraw
 *      sessions and records their status and transaction ids.
 *
 * Writes the result under "anchor" in deployments/testnet.json. The JWT and
 * the interactive URL's query string are bearer credentials, so neither is
 * written or printed: only JWT claims, its SHA-256, statuses and ids.
 *
 * Needs `pnpm build` (uses apps/api/dist/anchor.js) and the demo payer
 * passkey in .env (PAIDMARK_DEMO_PAYER_ACCOUNT, PAIDMARK_DEMO_PAYER_PASSKEY).
 *
 * Usage: node scripts/prove-anchor-sep45.mjs
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TestAnchor } from "../apps/api/dist/anchor.js";
import { PaidmarkStellar, decodeJwtClaims, hexToBytes, importSoftwarePasskey, signWithSoftwarePasskey } from "../packages/sdk/dist/index.js";
import { ROOT, readDeployment, writeDeployment } from "./live-api.mjs";

const log = (...a) => console.log("[anchor]", ...a);

function demoPayer() {
  const env = {};
  const file = join(ROOT, ".env");
  if (existsSync(file)) {
    for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = /^(PAIDMARK_DEMO_PAYER_ACCOUNT|PAIDMARK_DEMO_PAYER_PASSKEY)=(.*)$/.exec(raw.trim());
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
  const account = process.env.PAIDMARK_DEMO_PAYER_ACCOUNT ?? env.PAIDMARK_DEMO_PAYER_ACCOUNT;
  const b64 = process.env.PAIDMARK_DEMO_PAYER_PASSKEY ?? env.PAIDMARK_DEMO_PAYER_PASSKEY;
  if (!account || !b64) throw new Error("PAIDMARK_DEMO_PAYER_ACCOUNT and PAIDMARK_DEMO_PAYER_PASSKEY are required (run pnpm deploy:testnet)");
  return { account, b64 };
}

/** Origin, path and transaction_id of an interactive URL, without any token in its query. */
function safeUrl(url) {
  if (!url) return null;
  const u = new URL(url);
  return { origin: u.origin, path: u.pathname, transactionId: u.searchParams.get("transaction_id") };
}

async function main() {
  const d = readDeployment();
  const chain = new PaidmarkStellar({ rpcUrl: d.rpcUrl, readSource: d.accounts.relayer });
  const anchor = new TestAnchor();
  const { account, b64 } = demoPayer();
  const passkey = await importSoftwarePasskey(JSON.parse(Buffer.from(b64, "base64").toString("utf8")));
  const signer = (await chain.read(account, "get_signer")).value;
  log(`passkey account ${account} (paidmark-passkey-account, RP ID hash ${String(signer.rp_id_hash).slice(0, 12)}...)`);

  const info = await anchor.info("USDC");
  log(`stellar.toml: SEP-45 ${info.toml.webAuthForContractsEndpoint}, contract ${info.toml.webAuthContractId}`);
  log(`SEP-24 USDC deposit ${JSON.stringify(info.sep24?.deposit)}, withdraw ${JSON.stringify(info.sep24?.withdraw)}`);

  const latest = await chain.latestLedger();
  const ch = await anchor.challenge(account, latest.sequence);
  log(`SEP-45 challenge: ${ch.authorizationEntries.length} base64 chars, nonce ${ch.nonce}, server signature valid ${ch.serverSignatureValid}`);
  const sig = await signWithSoftwarePasskey(passkey, hexToBytes(ch.challengeHex32));
  const tok = await anchor.token(account, ch.authorizationEntries, ch.validUntilLedger, sig, ch.challengeHex32);
  const claims = tok.token ? decodeJwtClaims(tok.token) : null;
  log(`SEP-45 token: HTTP ${tok.status}, ${tok.accepted ? `JWT accepted (sub ${claims?.sub})` : `rejected: ${tok.anchorError}`}`);

  const sep24 = {};
  if (tok.token) {
    for (const kind of ["deposit", "withdraw"]) {
      const r = await anchor.interactive(kind, tok.token, account, "USDC", "5");
      sep24[kind] = { status: r.status, transactionId: r.id, interactive: safeUrl(r.url), anchorError: r.anchorError };
      log(`SEP-24 ${kind}: HTTP ${r.status}${r.id ? `, transaction ${r.id}` : ""}${r.anchorError ? `, ${r.anchorError}` : ""}`);
    }
  }

  const passed = {
    toml: Boolean(info.toml.webAuthForContractsEndpoint && info.toml.webAuthContractId),
    sep24Info: Boolean(info.sep24?.deposit?.enabled && info.sep24?.withdraw?.enabled),
    sep45Challenge: ch.serverSignatureValid === true,
    sep45Token: tok.accepted,
    sep24Deposit: sep24.deposit?.status === 200 && Boolean(sep24.deposit?.transactionId),
    sep24Withdraw: sep24.withdraw?.status === 200 && Boolean(sep24.withdraw?.transactionId),
  };
  const fresh = readDeployment();
  fresh.anchor = {
    domain: anchor.domain,
    verifiedAt: new Date().toISOString(),
    ledger: latest.sequence,
    account,
    accountContract: "paidmark-passkey-account",
    toml: {
      webAuthForContractsEndpoint: info.toml.webAuthForContractsEndpoint,
      webAuthContractId: info.toml.webAuthContractId,
      signingKey: info.toml.signingKey,
      transferServerSep24: info.toml.transferServerSep24,
    },
    sep24Info: info.sep24,
    sep45: {
      challenge: { serverSignatureValid: ch.serverSignatureValid, validUntilLedger: ch.validUntilLedger, nonce: ch.nonce, entries: 2 },
      token: {
        status: tok.status,
        accepted: tok.accepted,
        anchorError: tok.anchorError,
        jwtSha256: tok.token ? createHash("sha256").update(tok.token).digest("hex") : null,
        claims: claims ? { iss: claims.iss ?? null, sub: claims.sub ?? null, iat: claims.iat ?? null, exp: claims.exp ?? null, home_domain: claims.home_domain ?? null } : null,
      },
    },
    sep24,
    passed,
    note: "Live run of scripts/prove-anchor-sep45.mjs. The passkey signs the SEP-45 client entry; the anchor's web_auth_verify runs the account's __check_auth. JWT and interactive URL tokens are never recorded.",
  };
  writeDeployment(fresh);
  log(`recorded under "anchor" in deployments/testnet.json: ${Object.entries(passed).map(([k, v]) => `${k} ${v ? "PASS" : "FAIL"}`).join(", ")}`);
  return Object.values(passed).every(Boolean) ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error("[anchor] FAILED:", e?.stack ?? e);
    process.exit(1);
  },
);
