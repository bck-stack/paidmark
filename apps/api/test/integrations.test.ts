import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EMBED_DEFAULT_LABEL, parseAnchorToml } from "@paidmark/sdk";
import { createApp } from "../src/app.js";
import { TestAnchor, decodeAuthEntries, encodeAuthEntries, verifyServerEntry } from "../src/anchor.js";
import { C, G, TX_HASH, listen, makeService, postJson, tx } from "./helpers.js";

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "sep45-challenge.json"), "utf8")) as {
  account: string;
  authorization_entries: string;
  network_passphrase: string;
};
const TOML_TEXT = `SIGNING_KEY = "GCHLHDBOKG2JWMJQBTLSL5XG6NO7ESXI2TAQKZXCXWXB5WI2X6W233PR"
NETWORK_PASSPHRASE = "Test SDF Network ; September 2015"
TRANSFER_SERVER_SEP0024 = "https://testanchor.stellar.org/sep24"
WEB_AUTH_FOR_CONTRACTS_ENDPOINT = "https://testanchor.stellar.org/sep45/auth"
WEB_AUTH_CONTRACT_ID = "CD3LA6RKF5D2FN2R2L57MWXLBRSEWWENE74YBEFZSSGNJRJGICFGQXMX"`;
const TOML = parseAnchorToml(TOML_TEXT);

describe("SEP-45 challenge validation (recorded live testanchor.stellar.org challenge)", () => {
  it("decodes and re-encodes the authorization entries byte for byte", () => {
    const entries = decodeAuthEntries(fixture.authorization_entries);
    expect(entries).toHaveLength(2);
    expect(encodeAuthEntries(entries)).toBe(fixture.authorization_entries);
  });

  it("accepts the anchor's entries and verifies the server's ed25519 signature", async () => {
    const a = new TestAnchor();
    const entries = decodeAuthEntries(fixture.authorization_entries);
    const { server, nonce } = a.validate(entries, fixture.account, TOML);
    expect(nonce.length).toBeGreaterThan(8);
    expect(await verifyServerEntry(server, TOML.signingKey!, fixture.network_passphrase)).toBe(true);
    // A different signer does not verify.
    expect(await verifyServerEntry(server, G, fixture.network_passphrase)).toBe(false);
  });

  it("rejects entries for another account, contract or server key", () => {
    const a = new TestAnchor();
    const entries = decodeAuthEntries(fixture.authorization_entries);
    expect(() => a.validate(entries, C, TOML)).toThrow(/account argument/);
    expect(() => a.validate(entries, fixture.account, { ...TOML, webAuthContractId: C })).toThrow(/WEB_AUTH_CONTRACT_ID/);
    expect(() => a.validate(entries, fixture.account, { ...TOML, signingKey: G })).toThrow(/SIGNING_KEY/);
  });

  it("reads a second time after a dropped connection or a gateway error, and then says who is unreachable", async () => {
    const answers: (number | Error)[] = [new Error("socket hang up"), 503, 502, 200];
    const seen: string[] = [];
    const a = new TestAnchor(async (url) => {
      seen.push(String(url));
      const next = answers.shift() ?? new Error("socket hang up");
      if (next instanceof Error) throw next;
      return new Response(next === 200 ? "{}" : "bad gateway", { status: next });
    });
    await expect(a.toml()).rejects.toMatchObject({ status: 502, code: "AnchorUnreachable" });
    await expect(a.toml()).rejects.toMatchObject({ code: "AnchorNoSep45" });
    await expect(a.toml()).rejects.toThrow("testanchor.stellar.org is unreachable: socket hang up");
    expect(seen).toHaveLength(6);
  });

  it("challenge() fetches, validates and returns the 32-byte client payload to sign", async () => {
    const fetchImpl = async (url: string) => ({
      ok: true,
      status: 200,
      text: async () =>
        url.endsWith("stellar.toml")
          ? TOML_TEXT
          : JSON.stringify({ authorization_entries: fixture.authorization_entries, network_passphrase: fixture.network_passphrase }),
    });
    const a = new TestAnchor(fetchImpl);
    const ch = await a.challenge(fixture.account, 6_400_000);
    expect(ch).toMatchObject({ account: fixture.account, validUntilLedger: 6_400_120, serverSignatureValid: true });
    expect(ch.challengeHex32).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(ch.challengeBase64Url, "base64url").toString("hex")).toBe(ch.challengeHex32);
  });
});

describe("new API routes", () => {
  const withApp = async (service = makeService()) => listen(createApp(service));

  it("GET /embed/paidmark-button.js serves the 0-dependency button for any origin", async () => {
    const { server, base } = await withApp();
    try {
      const r = await fetch(`${base}/embed/paidmark-button.js`);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toMatch(/application\/javascript/);
      expect(r.headers.get("access-control-allow-origin")).toBe("*");
      expect(r.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
      const js = await r.text();
      expect(js).toContain(EMBED_DEFAULT_LABEL);
      expect(js).not.toMatch(/innerHTML|https?:\/\//);
    } finally {
      server.close();
    }
  });

  it("POST /api/invoices/:id/refund-unallocated validates the payer and returns the arbiter refund", async () => {
    const calls: unknown[] = [];
    const service = makeService({
      refundUnallocated: async (id, input) => {
        calls.push([id, input]);
        return { invoiceId: id, muxedAddress: "WAAA", payer: input.payer, token: C, paySymbol: "XLM", txRef: "ab".repeat(32), refKind: "transfer", refTransferTx: "ab".repeat(32), sentStroops: "700", allocatedStroops: "0", owedStroops: "700", unallocatedBeforeStroops: "700", refundedStroops: "700", txHash: TX_HASH, tx };
      },
    });
    const { server, base } = await withApp(service);
    try {
      expect((await postJson(base, "/api/invoices/1010/refund-unallocated", { payer: "nope" })).status).toBe(400);
      const r = await postJson(base, "/api/invoices/1010/refund-unallocated", { payer: G });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ refundedStroops: "700", refKind: "transfer" });
      expect(calls).toEqual([[1010, { payer: G }]]);
    } finally {
      server.close();
    }
  });

  it("anchor routes validate the passkey account, XDR and JWT before reaching the service", async () => {
    const seen: string[] = [];
    const service = makeService({
      anchorChallenge: async (account) => {
        seen.push(`challenge:${account}`);
        return { account } as never;
      },
      anchorToken: async (i) => {
        seen.push(`token:${i.account}`);
        return { account: i.account, status: 200, accepted: true, token: "a.b.c", anchorError: null };
      },
      anchorInteractive: async (i) => {
        seen.push(`${i.kind}:${i.assetCode}`);
        return { kind: i.kind, assetCode: i.assetCode, status: 200, url: "https://anchor/x", id: "1", anchorError: null };
      },
    });
    const { server, base } = await withApp(service);
    try {
      expect((await postJson(base, "/api/anchor/sep45/challenge", { account: G })).status).toBe(400);
      expect((await postJson(base, "/api/anchor/sep45/challenge", { account: C })).status).toBe(200);
      const sig = { signatureHex64: "ab".repeat(64), authenticatorDataHex: "00".repeat(37), clientDataJsonBase64: Buffer.from('{"type":"webauthn.get"}').toString("base64") };
      expect((await postJson(base, "/api/anchor/sep45/token", { account: C, authorizationEntries: "not base64!", validUntilLedger: 5, ...sig })).status).toBe(400);
      const tok = await postJson(base, "/api/anchor/sep45/token", { account: C, authorizationEntries: fixture.authorization_entries, validUntilLedger: 5, ...sig });
      expect(tok.status).toBe(200);
      expect(tok.headers.get("cache-control")).toBe("no-store");
      expect((await postJson(base, "/api/anchor/sep24/interactive", { kind: "deposit", token: "bad token", account: C })).status).toBe(400);
      const dep = await postJson(base, "/api/anchor/sep24/interactive", { kind: "withdraw", token: "aaaaaaaa.bbbbbbbb.cccc", account: C });
      expect(await dep.json()).toMatchObject({ url: "https://anchor/x" });
      expect(seen).toEqual([`challenge:${C}`, `token:${C}`, "withdraw:USDC"]);
    } finally {
      server.close();
    }
  });

  it("CCTP routes validate the domain, tx hash and message shape", async () => {
    const seen: string[] = [];
    const service = makeService({
      cctpAttestation: async (d, h) => {
        seen.push(`${d}:${h}`);
        return { sourceDomain: d, txHash: h, status: 404, messages: [], error: "Message not found" };
      },
      cctpReceive: async () => {
        seen.push("receive");
        return { forwardRecipient: C, amountStroops: "10", txHash: TX_HASH, tx };
      },
    });
    const { server, base } = await withApp(service);
    try {
      expect((await fetch(`${base}/api/cctp/attestation/6/xyz`)).status).toBe(400);
      expect((await fetch(`${base}/api/cctp/attestation/6/0x${"ab".repeat(32)}`)).status).toBe(200);
      expect((await postJson(base, "/api/cctp/receive", { message: "0x00", attestation: "0x00" })).status).toBe(400);
      expect((await postJson(base, "/api/cctp/receive", { message: "0x" + "00".repeat(200), attestation: "0x" + "11".repeat(65) })).status).toBe(200);
      expect(seen).toEqual([`6:0x${"ab".repeat(32)}`, "receive"]);
    } finally {
      server.close();
    }
  });
});
