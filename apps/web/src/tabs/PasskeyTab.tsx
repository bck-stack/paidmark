import { useEffect, useState } from "react";
import { bytesToHex, isLowS, randomBytes, sigDataToJson } from "@paidmark/sdk/browser";
import { api, type PasskeyAccountInfo, type RotatePasskeyResult } from "../api";
import { BE_THE_CLIENT_TITLE, BeTheClient } from "../components/BeTheClient";
import { AnchorCard, CctpPanel } from "../components/Rails";
import { AddressLink, Badge, Button, Card, CardHeader, CopyButton, ErrorNote, KV, TxLink, inputClass, short } from "../components/ui";
import { RecoveryFileCard } from "../components/RecoveryFileCard";
import { cpu, xlmFromStroops } from "../format";
import { useMode, withMode } from "../mode";
import { createPasskeyAccount, type RecoveryChoice } from "../passkeyAccount";
import { isTelegramMiniApp, openInBrowser } from "../telegramWebApp";
import {
  createInstantPasskey,
  forgetWallet,
  isBrowserPasskeyAvailable,
  rotatedWallet,
  saveWallet,
  signChallenge,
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

const RECOVERY_CHOICES: { id: RecoveryChoice; title: string; plain: string; technical: string }[] = [
  {
    id: "own",
    title: "Only my own recovery file",
    plain: "Nobody else can get back in, this server included. The file works even if Paidmark is gone.",
    technical: "CAP-71 guardian: an ed25519 key made in this browser and written to your file. It signs rotate_passkey itself, from its own account and without Paidmark's API.",
  },
  {
    id: "helper",
    title: "Paidmark helps me back in",
    plain: "You keep a code. With it, this server puts a new key on the account; it cannot sign payments directly.",
    technical: "CAP-71 guardian: a separate API key that can only invoke rotate_passkey (a direct transfer from it fails with Error(Auth, InvalidAction)) and acts only for the per-account recovery code. Rotation grants future signing power, so this is a Testnet trust model.",
  },
  { id: "none", title: "No way back in", plain: "Lose the device and you lose the account.", technical: "No guardian: only the current passkey can rotate itself." },
];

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
  const [busy, setBusy] = useState<"bio" | "soft" | "verify" | "recover" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [verify, setVerify] = useState<VerifyResult | null>(null);
  const [recovery, setRecovery] = useState<RecoveryChoice>("own");
  const [onChain, setOnChain] = useState<PasskeyAccountInfo | null>(null);
  const [recoveryInput, setRecoveryInput] = useState("");
  const [rotation, setRotation] = useState<(RotatePasskeyResult & { onChainMatches: boolean }) | null>(null);
  const [recoverError, setRecoverError] = useState<string | null>(null);

  useEffect(() => {
    void isBrowserPasskeyAvailable().then(setBiometric);
  }, []);

  // Live signer read: active credential id, pinned RP ID hash and guardian.
  const account = wallet?.meta.accountAddress ?? null;
  const credential = wallet?.meta.credentialIdHex ?? null;
  useEffect(() => {
    setOnChain(null);
    if (!account) return;
    let live = true;
    api
      .passkeyInfo(account)
      .then((i) => live && setOnChain(i))
      .catch(() => live && setOnChain(null));
    return () => {
      live = false;
    };
  }, [account, credential]);

  useEffect(() => {
    setRecoveryInput(wallet?.meta.recoveryCode ?? "");
  }, [wallet?.meta.recoveryCode]);

  const create = async (kind: "bio" | "soft") => {
    setBusy(kind);
    setError(null);
    setVerify(null);
    try {
      const rec = await createPasskeyAccount(kind === "bio" ? "biometric" : "instant", recovery);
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

  /**
   * Lost device: makes a fresh replacement key in this browser and asks the
   * guardian to swap it in on-chain. The account address never changes.
   */
  const recover = async () => {
    if (!wallet) return;
    setBusy("recover");
    setRecoverError(null);
    setRotation(null);
    try {
      const next = await createInstantPasskey();
      const r = await api.rotatePasskey({
        accountId: wallet.meta.accountAddress,
        newCredentialId: bytesToHex(next.credentialId),
        newPublicKey: bytesToHex(next.publicKey),
        newRpId: next.rpId,
        recoveryCode: recoveryInput.trim(),
      });
      const info = await api.passkeyInfo(wallet.meta.accountAddress).catch(() => null);
      const rec = rotatedWallet(wallet, next, r);
      await saveWallet(rec);
      onWallet(rec);
      setOnChain(info);
      setVerify(null);
      setRotation({ ...r, onChainMatches: info?.credentialIdHex === r.newCredentialId });
    } catch (e) {
      setRecoverError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const forget = async () => {
    await forgetWallet();
    onWallet(null);
    setVerify(null);
    setRotation(null);
  };

  const guardian = onChain?.guardian ?? wallet?.meta.guardian ?? null;

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <Card>
        <CardHeader
          title="Create a seed-free passkey wallet"
          subtitle={
            plain
              ? "No extension, no 24 words, no fee. Your account is ready in seconds."
              : "No extension, no 24 words, no XLM. The sponsor relayer deploys your smart account in one fee-bumped transaction."
          }
        />
        <div className="space-y-4 p-5">
          {biometric !== false && (
            <div className="rounded-lg border border-line p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-[14px] font-semibold" data-testid="biometric-title">
                    {plain ? "Face ID / Touch ID / Windows Hello" : "Biometric Passkey (WebAuthn ES256)"}
                  </p>
                  <p className="text-[13px] text-ink-faint">
                    {plain
                      ? "Sign in with your device's built-in biometrics. Your private key never leaves your device."
                      : "Face ID, Touch ID or Windows Hello. The private key never leaves your device."}
                  </p>
                </div>
                <Button variant="cobalt" onClick={() => create("bio")} busy={busy === "bio"} disabled={!biometric || busy !== null} testId="create-biometric">
                  Create Biometric Passkey
                </Button>
              </div>
            </div>
          )}
          <div className="rounded-lg border border-line p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-[14px] font-semibold">{plain ? "A key kept on this device" : "Instant Browser P-256 Passkey"}</p>
                <p className="text-[13px] text-ink-faint">
                  {plain
                    ? "One tap and your account is ready. The key cannot be copied out of this browser."
                    : "WebCrypto P-256 key, non-extractable, stored in this browser. Produces the same W3C assertion format."}
                </p>
              </div>
              <Button variant={biometric === false ? "cobalt" : "primary"} onClick={() => create("soft")} busy={busy === "soft"} disabled={busy !== null} testId="create-instant">
                Create Instant Passkey
              </Button>
            </div>
            {biometric === false && (
              <div className="mt-3 border-t border-line pt-3 text-[13px] text-ink-faint" data-testid="no-biometric-note">
                {isTelegramMiniApp() ? (
                  <>
                    <p>Prefer Face ID or a fingerprint? Telegram does not let a page inside it use them, but your browser does.</p>
                    <Button variant="secondary" className="mt-2" onClick={() => openInBrowser("/?tab=passkey")} testId="open-in-browser">
                      Open in My Browser
                    </Button>
                  </>
                ) : (
                  "This browser offers no face or fingerprint check, and this key does the same job."
                )}
              </div>
            )}
          </div>
          <fieldset className="rounded-lg border border-line p-4" data-testid="recovery-choice">
            <legend className="px-1 text-[14px] font-semibold">If you lose this device</legend>
            {RECOVERY_CHOICES.map((c) => (
              <label key={c.id} className="flex cursor-pointer items-start gap-3 py-1.5">
                <input type="radio" name="recovery" className="mt-0.5 h-4 w-4 shrink-0 accent-cobalt" checked={recovery === c.id} onChange={() => setRecovery(c.id)} data-testid={`recovery-${c.id}`} />
                <span className="min-w-0">
                  <span className="block text-[13px] font-semibold">{c.title}</span>
                  <span className="block text-[12px] text-ink-faint">{plain ? c.plain : c.technical}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <ErrorNote error={error} />
          {!wallet && (
            <p className="text-[13px]">
              Already have an account?{" "}
              <a className="font-semibold text-cobalt hover:underline" href={withMode("/?view=recover", mode)} data-testid="open-recover">
                Open it with your recovery file
              </a>
            </p>
          )}
          <p className="text-[12px] leading-relaxed text-ink-faint">
            Testnet demo: after deployment the sponsor also sends 300 Testnet XLM of settlement funds to the new account so it can pay
            invoices. Fees are always paid by the sponsor through FeeBumpTransaction.
          </p>
        </div>
      </Card>

      {/* A phone shows the account first once there is one, and no empty card before that. */}
      <Card className={wallet ? "max-lg:order-first" : "max-lg:hidden lg:self-start"}>
        <CardHeader
          title="Your passkey smart account"
          subtitle={
            plain
              ? "Your device approves every payout directly on-chain (no server holds your key)"
              : "paidmark-passkey-account implements CustomAccountInterface::__check_auth"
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
            <RecoveryFileCard wallet={wallet} className="mt-3" />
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
              <KV
                k={plain ? "Active key on-chain" : "Active credential id (get_signer)"}
                v={
                  onChain ? (
                    <span className="mono text-[12px]" data-testid="onchain-credential">
                      {short(onChain.credentialIdHex, 8, 6)}
                      {onChain.rotationCount > 0 ? ` (rotated ${onChain.rotationCount}x)` : ""}
                    </span>
                  ) : (
                    "reading..."
                  )
                }
              />
              <KV
                k={plain ? "Recovery helper" : "CAP-71 guardian"}
                v={guardian ? <AddressLink address={guardian} /> : <span className="text-[12px] text-ink-faint">none</span>}
              />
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

            <BeTheClient wallet={wallet} className="mt-5" />

            {guardian && (
              <div className="mt-5 rounded-lg border border-ochre/30 bg-ochre-wash p-4" data-testid="recovery-panel">
                <p className="text-[14px] font-bold">
                  {plain ? "Lost Device? Recover Account" : "Lost Device? Recover Account (CAP-71 Guardian Rotation)"}
                </p>
                <p className="mt-1 text-[12px] text-ink-soft">
                  {plain
                    ? "Makes a brand-new key in this browser and swaps it in for the lost one. Your account address and money stay exactly where they are, and you pay no fee."
                    : "Generates a fresh WebCrypto P-256 key, then the guardian authorizes rotate_passkey through delegate_auth (ADDRESS_WITH_DELEGATES credentials) in a sponsor fee-bumped transaction. The C... address never changes."}
                </p>
                {onChain && !onChain.guardianIsApiGuardian ? (
                  <p className="mt-2 text-[13px]" data-testid="own-guardian">
                    Only your recovery file can do this, not this server.{" "}
                    <a className="font-semibold text-cobalt hover:underline" href={withMode("/?view=recover", mode)}>
                      Open the file
                    </a>
                  </p>
                ) : (
                  <>
                    <label className="mt-3 block text-[12px] font-semibold text-ink-soft" htmlFor="recovery-code">
                      Recovery code {wallet.meta.recoveryCode ? "(saved in this browser; keep a copy elsewhere)" : "(paste the code you saved)"}
                    </label>
                    <div className="mt-1 flex flex-wrap gap-2">
                      <input
                        id="recovery-code"
                        className={`${inputClass} mono min-w-0 flex-1 basis-56 text-[12px]`}
                        value={recoveryInput}
                        onChange={(e) => setRecoveryInput(e.target.value)}
                        placeholder="32 hex characters"
                        spellCheck={false}
                        autoComplete="off"
                        data-testid="recovery-code"
                      />
                      {wallet.meta.recoveryCode && <CopyButton text={wallet.meta.recoveryCode} label="Copy code" />}
                    </div>
                    <Button
                      variant="primary"
                      className="mt-3"
                      onClick={recover}
                      busy={busy === "recover"}
                      disabled={busy !== null || !/^[0-9a-fA-F]{32}$/.test(recoveryInput.trim())}
                      testId="recover-account"
                    >
                      {plain ? "Recover my account (1 click)" : "Rotate passkey via guardian on Testnet"}
                    </Button>
                  </>
                )}
                <ErrorNote error={recoverError} />
                {rotation && (
                  <div className="mt-3 rounded-lg border border-forest/25 bg-forest-wash p-3 text-[13px]" data-testid="rotation-result">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="forest">{plain ? "ACCOUNT RECOVERED" : "PASSKEY ROTATED ON-CHAIN"}</Badge>
                      <TxLink hash={rotation.txHash} label="View on Stellar Expert" />
                    </div>
                    <div className="mt-2 divide-y divide-forest/15">
                      <KV k={plain ? "Account (unchanged)" : "Smart account (unchanged C...)"} v={<AddressLink address={rotation.accountId} />} />
                      <KV k={plain ? "New key id" : "New credential id"} v={<span className="mono text-[12px]">{short(rotation.newCredentialId, 8, 6)}</span>} />
                      <KV k={plain ? "Old key id (now useless)" : "Old credential id (revoked)"} v={<span className="mono text-[12px]">{short(rotation.oldCredentialId, 8, 6)}</span>} />
                      <KV k={plain ? "Checked on-chain" : "get_signer matches new key"} v={rotation.onChainMatches ? "yes" : "pending"} />
                      {!plain && <KV k="Total CPU" v={cpu(rotation.cpuInstructions)} />}
                      <KV k="Fee paid by you" v={<span className="font-semibold text-forest">0 XLM{rotation.feeBumped ? " (fee bump)" : ""}</span>} />
                    </div>
                  </div>
                )}
              </div>
            )}

          </div>
        ) : (
          <div className="p-5 text-[13px] text-ink-faint">
            <p>No wallet in this browser yet. Create one on the left; it becomes the payer you can approve milestone releases with.</p>
            <p className="mt-3 rounded-lg border border-cobalt/25 bg-cobalt-wash px-3 py-2 text-cobalt" data-testid="be-the-client-hint">
              <span className="font-semibold">{BE_THE_CLIENT_TITLE}:</span> create your {plain ? "face unlock, fingerprint or Windows Hello passkey (or an instant browser key)" : "Face ID / Windows Hello / WebCrypto passkey"} on the left, then
              open a 2 EUR invoice from here that only your own key pays and approves.
            </p>
          </div>
        )}
      </Card>
      <details className="min-w-0 lg:col-span-2" data-testid="passkey-rails">
        <summary className="cursor-pointer rounded-xl border border-line bg-white px-5 py-4 text-[15px] font-semibold">Add or cash out money: from a bank, or from another chain</summary>
        <div className="mt-4 grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <AnchorCard wallet={wallet} />
          <CctpPanel account={wallet?.meta.accountAddress ?? null} />
        </div>
      </details>
    </div>
  );
}
