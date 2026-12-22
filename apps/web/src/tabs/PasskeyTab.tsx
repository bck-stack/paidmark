import { useEffect, useState } from "react";
import { bytesToHex, isLowS, randomBytes, sigDataToJson } from "@waybill/sdk/browser";
import { api } from "../api";
import { Badge, Button, Card, CardHeader, CopyButton, ErrorNote, KV, TxLink, short } from "../components/ui";
import { cpu, xlmFromStroops } from "../format";
import { useMode } from "../mode";
import {
  createBiometricPasskey,
  createInstantPasskey,
  forgetWallet,
  isBrowserPasskeyAvailable,
  saveWallet,
  signChallenge,
  toMeta,
  type NewPasskey,
  type WalletRecord,
} from "../wallet";

interface VerifyResult {
  verified: boolean;
  cpuInstructions: number;
  method: string;
  challengeHex: string;
  lowS: boolean;
  clientDataJson: string;
  authDataLen: number;
}

export function PasskeyTab({
  wallet,
  onWallet,
  onDone,
}: {
  wallet: WalletRecord | null;
  onWallet: (w: WalletRecord | null) => void;
  onDone: () => void;
}) {
  const { mode } = useMode();
  const plain = mode === "plain";
  const [biometric, setBiometric] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<"bio" | "soft" | "verify" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [verify, setVerify] = useState<VerifyResult | null>(null);

  useEffect(() => {
    void isBrowserPasskeyAvailable().then(setBiometric);
  }, []);

  const create = async (kind: "bio" | "soft") => {
    setBusy(kind);
    setError(null);
    setVerify(null);
    try {
      const pk: NewPasskey = kind === "bio" ? await createBiometricPasskey() : await createInstantPasskey();
      const r = await api.deployPasskey({
        credentialIdHex: bytesToHex(pk.credentialId),
        publicKeyHex65: bytesToHex(pk.publicKey),
        fundTestXlm: true,
        // Pin the account to this relying party: assertions made for any
        // other origin are rejected on-chain with RpIdMismatch.
        rpId: pk.rpId,
      });
      const rec: WalletRecord = {
        meta: toMeta(pk, r.accountAddress, {
          deployTxHash: r.txHash,
          fundingTxHash: r.fundingTxHash,
          feeSponsoredStroops: r.feeSponsoredStroops,
          rpIdHashHex: r.rpIdHashHex,
        }),
        privateKey: pk.privateKey,
      };
      await saveWallet(rec);
      onWallet(rec);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const signAndVerify = async () => {
    if (!wallet) return;
    setBusy("verify");
    setError(null);
    try {
      const challenge = randomBytes(32);
      const sig = await signChallenge(wallet, challenge);
      const r = await api.verifyPasskey({
        accountAddress: wallet.meta.accountAddress,
        challengeHex32: bytesToHex(challenge),
        ...sigDataToJson(sig),
      });
      setVerify({
        ...r,
        challengeHex: bytesToHex(challenge),
        lowS: isLowS(sig.signature),
        clientDataJson: new TextDecoder().decode(sig.clientDataJson),
        authDataLen: sig.authenticatorData.length,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const forget = async () => {
    await forgetWallet();
    onWallet(null);
    setVerify(null);
  };

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <Card>
        <CardHeader
          title="Create a seed-free passkey wallet"
          subtitle="No extension, no 24 words, no XLM. The sponsor relayer deploys your smart account in one fee-bumped transaction."
        />
        <div className="space-y-4 p-5">
          <div className="rounded-lg border border-line p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-[14px] font-semibold" data-testid="biometric-title">
                  {plain ? "FaceID / TouchID / Windows Hello" : "Biometric Passkey (WebAuthn ES256)"}
                </p>
                <p className="text-[13px] text-ink-faint">
                  {plain
                    ? "Sign in with your device's built-in biometrics. Your private key never leaves your device."
                    : "FaceID, TouchID or Windows Hello. The private key never leaves your device."}
                </p>
              </div>
              <Button variant="cobalt" onClick={() => create("bio")} busy={busy === "bio"} disabled={!biometric || busy !== null} testId="create-biometric">
                Create Biometric Passkey
              </Button>
            </div>
            {biometric === false && (
              <p className="mt-2 text-[12px] text-ochre">
                No platform authenticator detected in this browser. WebAuthn also needs a domain such as localhost or an https origin. Use
                the instant passkey below instead.
              </p>
            )}
          </div>
          <div className="rounded-lg border border-line p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-[14px] font-semibold">Instant Browser P-256 Passkey</p>
                <p className="text-[13px] text-ink-faint">
                  WebCrypto P-256 key, non-extractable, stored in this browser. Produces the same W3C assertion format.
                </p>
              </div>
              <Button variant="primary" onClick={() => create("soft")} busy={busy === "soft"} disabled={busy !== null} testId="create-instant">
                Create Instant Passkey
              </Button>
            </div>
          </div>
          <ErrorNote error={error} />
          <p className="text-[12px] leading-relaxed text-ink-faint">
            Testnet demo: after deployment the sponsor also sends 300 Testnet XLM of settlement funds to the new account so it can pay
            invoices. Fees are always paid by the sponsor through FeeBumpTransaction.
          </p>
        </div>
      </Card>

      <Card>
        <CardHeader
          title="Your passkey smart account"
          subtitle={
            plain
              ? "Your device approves every payout directly on-chain (no server holds your key)"
              : "waybill-passkey-account implements CustomAccountInterface::__check_auth"
          }
          right={wallet ? <Badge tone="cobalt">{wallet.meta.kind === "browser" ? "Biometric" : "Instant P-256"}</Badge> : undefined}
        />
        {wallet ? (
          <div className="p-5">
            <div className="rounded-lg border border-line bg-paper p-3">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Account address</p>
              <p className="mono mt-1 text-[13px] break-anywhere" data-testid="wallet-address">
                {wallet.meta.accountAddress}
              </p>
              <div className="mt-2 flex gap-2">
                <CopyButton text={wallet.meta.accountAddress} />
                <a
                  className="inline-flex items-center rounded-lg border border-line bg-white px-3.5 py-2 text-[13px] font-semibold hover:bg-paper"
                  href={`https://stellar.expert/explorer/testnet/contract/${wallet.meta.accountAddress}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Stellar Expert
                </a>
              </div>
            </div>
            <div className="mt-3 divide-y divide-line">
              <KV k="P-256 public key" v={<span className="mono text-[12px]">{short(wallet.meta.publicKeyHex, 10, 8)}</span>} />
              <KV k="Credential id" v={<span className="mono text-[12px]">{short(wallet.meta.credentialIdHex, 8, 6)}</span>} />
              <KV
                k="RP ID pin"
                v={
                  wallet.meta.rpIdHashHex ? (
                    <span className="text-[12px]">
                      {wallet.meta.rpId} <span className="mono text-ink-faint">sha256 {short(wallet.meta.rpIdHashHex, 6, 4)}</span>
                    </span>
                  ) : (
                    "not pinned (any origin)"
                  )
                }
              />
              <KV k="Deployment tx" v={wallet.meta.deployTxHash ? <TxLink hash={wallet.meta.deployTxHash} /> : "already deployed"} />
              <KV k="Fee paid by you" v={<span className="font-semibold text-forest">0 XLM</span>} />
              <KV k="Fee paid by sponsor" v={xlmFromStroops(wallet.meta.feeSponsoredStroops)} />
              {wallet.meta.fundingTxHash && <KV k="Testnet settlement funds" v={<TxLink hash={wallet.meta.fundingTxHash} />} />}
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button variant="cobalt" onClick={signAndVerify} busy={busy === "verify"} testId="sign-verify">
                Sign & Verify On-Chain (secp256r1)
              </Button>
              <Button variant="ghost" onClick={forget}>
                Forget wallet
              </Button>
            </div>
            {verify && (
              <div className="mt-4 rounded-lg border border-forest/25 bg-forest-wash p-3" data-testid="verify-result">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="forest">{verify.verified ? "VERIFIED ON-CHAIN" : "NOT VERIFIED"}</Badge>
                  <span className="text-[13px] num">{cpu(verify.cpuInstructions)} CPU instructions</span>
                </div>
                <div className="mt-2 divide-y divide-forest/15">
                  <KV k="Contract call" v={<span className="mono text-[12px]">{verify.method}</span>} />
                  <KV k="Challenge" v={<span className="mono text-[12px]">{short(verify.challengeHex, 10, 8)}</span>} />
                  <KV k="Signature" v={verify.lowS ? "64-byte r || s, low-S normalized" : "high-S"} />
                  <KV k="authenticatorData" v={`${verify.authDataLen} bytes, User Present set`} />
                </div>
                <pre className="mono mt-2 max-h-24 overflow-auto rounded bg-white p-2 text-[11px] whitespace-pre-wrap break-anywhere">
                  {verify.clientDataJson}
                </pre>
              </div>
            )}

          </div>
        ) : (
          <div className="p-5 text-[13px] text-ink-faint">
            No wallet in this browser yet. Create one on the left; it becomes the payer you can approve milestone releases with.
          </div>
        )}
      </Card>
    </div>
  );
}
