import { describe, expect, it } from "vitest";
import {
  P256_HALF_N,
  base64UrlDecode,
  base64UrlEncode,
  buildClientDataJson,
  bytesToHex,
  compactToDer,
  createSoftwarePasskey,
  derToCompactLowS,
  exportSoftwarePasskey,
  extractPublicKeyFromCose,
  extractPublicKeyFromSpki,
  hexToBytes,
  importSoftwarePasskey,
  isLowS,
  normalizeLowS,
  sigDataFromJson,
  sigDataToJson,
  signWithSoftwarePasskey,
  toHighS,
  verifyAssertionLocally,
  webAuthnDigest,
} from "../src/index.js";

describe("base64url", () => {
  it("matches the Rust contract vectors", () => {
    expect(base64UrlEncode(new Uint8Array(32))).toBe("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    expect(base64UrlEncode(new Uint8Array(32).fill(0xff))).toBe("__________________________________________8");
    const seq = Uint8Array.from({ length: 32 }, (_, i) => i);
    expect(base64UrlEncode(seq)).toBe("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
  });

  it("round-trips arbitrary lengths", () => {
    for (let n = 0; n < 10; n++) {
      const b = Uint8Array.from({ length: n }, (_, i) => (i * 37) & 0xff);
      expect(base64UrlDecode(base64UrlEncode(b))).toEqual(b);
    }
  });
});

describe("low-S normalization", () => {
  it("flips a high-S signature into the low half", async () => {
    const pk = await createSoftwarePasskey();
    const sig = await signWithSoftwarePasskey(pk, new Uint8Array(32).fill(1));
    expect(isLowS(sig.signature)).toBe(true);
    const high = toHighS(sig.signature);
    expect(isLowS(high)).toBe(false);
    expect(normalizeLowS(high)).toEqual(sig.signature);
  });

  it("rejects out-of-range scalars", () => {
    expect(() => normalizeLowS(new Uint8Array(64))).toThrow();
    expect(() => normalizeLowS(new Uint8Array(63))).toThrow();
  });

  it("half order constant is n >> 1", () => {
    expect(P256_HALF_N.toString(16)).toBe("7fffffff800000007fffffffffffffffde737d56d38bcf4279dce5617e3192a8");
  });
});

describe("DER conversion", () => {
  it("round-trips compact to DER and back", async () => {
    const pk = await createSoftwarePasskey();
    for (let i = 0; i < 5; i++) {
      const sig = await signWithSoftwarePasskey(pk, new Uint8Array(32).fill(i));
      expect(derToCompactLowS(compactToDer(sig.signature))).toEqual(sig.signature);
    }
  });

  it("normalizes high-S DER from authenticators", async () => {
    const pk = await createSoftwarePasskey();
    const sig = await signWithSoftwarePasskey(pk, new Uint8Array(32).fill(9));
    const der = compactToDer(toHighS(sig.signature));
    expect(derToCompactLowS(der)).toEqual(sig.signature);
  });

  it("handles short r values with leading zeros", () => {
    const r = new Uint8Array(32);
    r[31] = 5;
    const s = new Uint8Array(32);
    s[31] = 7;
    const compact = new Uint8Array([...r, ...s]);
    const der = compactToDer(compact);
    expect(bytesToHex(der)).toBe("3006020105020107");
    expect(derToCompactLowS(der)).toEqual(compact);
  });

  it("rejects malformed DER", () => {
    expect(() => derToCompactLowS(Uint8Array.of(0x31, 0))).toThrow();
    expect(() => derToCompactLowS(Uint8Array.of(0x30, 0x06, 0x02, 0x01, 0x05, 0x02, 0x01))).toThrow();
    expect(() => derToCompactLowS(Uint8Array.of(0x30, 0x03, 0x02, 0x01, 0x05, 0x00))).toThrow();
  });
});

describe("public key extraction", () => {
  it("extracts the raw key from SPKI", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    expect(extractPublicKeyFromSpki(spki)).toEqual(raw);
  });

  it("extracts the raw key from a COSE EC2 key", () => {
    const x = new Uint8Array(32).fill(0x11);
    const y = new Uint8Array(32).fill(0x22);
    // {1: 2, 3: -7, -1: 1, -2: x, -3: y}
    const cose = new Uint8Array([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20, ...x, 0x22, 0x58, 0x20, ...y]);
    const pk = extractPublicKeyFromCose(cose);
    expect(pk[0]).toBe(4);
    expect(pk.subarray(1, 33)).toEqual(x);
    expect(pk.subarray(33)).toEqual(y);
  });

  it("rejects non P-256 COSE keys", () => {
    const cose = new Uint8Array([0xa2, 0x01, 0x01, 0x20, 0x06]);
    expect(() => extractPublicKeyFromCose(cose)).toThrow();
  });
});

describe("software passkey assertions", () => {
  it("produces a W3C assertion that verifies with the same math as the contract", async () => {
    const pk = await createSoftwarePasskey("paidmark.example");
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const sig = await signWithSoftwarePasskey(pk, challenge);
    expect(sig.signature.length).toBe(64);
    expect(sig.authenticatorData.length).toBe(37);
    expect(sig.authenticatorData[32]).toBe(0x05);
    const cdj = new TextDecoder().decode(sig.clientDataJson);
    expect(cdj).toContain('"type":"webauthn.get"');
    expect(cdj).toContain(`"challenge":"${base64UrlEncode(challenge)}"`);
    expect(await verifyAssertionLocally(pk.publicKey, sig)).toBe(true);
    expect((await webAuthnDigest(sig)).length).toBe(32);
  });

  it("fails local verification for a tampered authenticator data", async () => {
    const pk = await createSoftwarePasskey();
    const sig = await signWithSoftwarePasskey(pk, new Uint8Array(32));
    const tampered = { ...sig, authenticatorData: Uint8Array.from(sig.authenticatorData) };
    tampered.authenticatorData[36] ^= 1;
    expect(await verifyAssertionLocally(pk.publicKey, tampered)).toBe(false);
  });

  it("survives export and import", async () => {
    const pk = await createSoftwarePasskey();
    const restored = await importSoftwarePasskey(await exportSoftwarePasskey(pk));
    expect(restored.publicKey).toEqual(pk.publicKey);
    const sig = await signWithSoftwarePasskey(restored, new Uint8Array(32).fill(3));
    expect(await verifyAssertionLocally(pk.publicKey, sig)).toBe(true);
  });

  it("rejects challenges that are not 32 bytes", async () => {
    const pk = await createSoftwarePasskey();
    await expect(signWithSoftwarePasskey(pk, new Uint8Array(31))).rejects.toThrow();
  });

  it("transport JSON round-trips", async () => {
    const pk = await createSoftwarePasskey();
    const sig = await signWithSoftwarePasskey(pk, new Uint8Array(32).fill(4));
    expect(sigDataFromJson(sigDataToJson(sig))).toEqual(sig);
  });

  it("builds an exact clientDataJSON document", () => {
    const json = new TextDecoder().decode(buildClientDataJson(new Uint8Array(32), "https://paidmark.example"));
    expect(json).toBe(
      '{"type":"webauthn.get","challenge":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","origin":"https://paidmark.example","crossOrigin":false}',
    );
  });

  it("hex helpers validate input", () => {
    expect(bytesToHex(hexToBytes("00ff10"))).toBe("00ff10");
    expect(() => hexToBytes("abc")).toThrow();
    expect(() => hexToBytes("zz")).toThrow();
  });
});
