import { useEffect, useState, type ReactNode } from "react";
import { STELLAR_TESTNET, bytesToHex, fromE7, parseRecoveryFile, recoveryFileText, type RecoveryFile } from "@paidmark/sdk/browser";
import type { MovedMoney, RescueAccount } from "@paidmark/sdk/rescue";
import { api } from "./api";
import { PageShell } from "./components/Header";
import { AddressLink, Button, Card, ErrorNote, KV, TxLink, inputClass, short } from "./components/ui";
import { useMode, withMode } from "./mode";
import { createBiometricPasskey, createInstantPasskey, forgetWallet, isBrowserPasskeyAvailable, saveWallet, toMeta, type WalletRecord } from "./wallet";

/** The Stellar library, loaded when a file is opened. The browser then talks to Stellar's public servers itself. */
const loadRescue = () => import("@paidmark/sdk/rescue");

/** `/?view=recover`: opens an account on a new device, or takes its money out, with the recovery file. */
export function RecoverView({ wallet, onWallet }: { wallet: WalletRecord | null; onWallet: (w: WalletRecord | null) => void }) {
  const { mode } = useMode();
  const [text, setText] = useState("");
  const [file, setFile] = useState<RecoveryFile | null>(null);
  const [account, setAccount] = useState<RescueAccount | null>(null);
  const [byCode, setByCode] = useState({ account: "", code: "" });
  const [to, setTo] = useState("");
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState<{ txHash: string; account: string } | null>(null);
  const [moved, setMoved] = useState<MovedMoney | null>(null);

  useEffect(() => {
    document.title = "Lost your device? | Paidmark";
  }, []);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const open = (body: string) =>
    run("Reading the account", async () => {
      setFile(null);
      setAccount(null);
      setOpened(null);
      setMoved(null);
      const f = parseRecoveryFile(body);
      const { PaidmarkStellar, lookAtAccount } = await loadRescue();
      setAccount(await lookAtAccount(new PaidmarkStellar(), f.account));
      setFile(f);
    });

  const other = wallet && file && wallet.meta.accountAddress !== file.account ? wallet.meta.accountAddress : null;

  const openHere = () =>
    run("Opening the account", async () => {
      const f = file!;
      // A face or fingerprint key belongs to this website, so it fits only an account of this website.
      const biometric = f.rpId === location.hostname && (await isBrowserPasskeyAvailable());
      const next = biometric ? await createBiometricPasskey() : { ...(await createInstantPasskey()), rpId: f.rpId };
      let r: { txHash: string; rotationCount: number };
      if (f.recoveryKey) {
        const { PaidmarkStellar, swapPasskey } = await loadRescue();
        const done = await swapPasskey(new PaidmarkStellar(), f, next);
        r = { txHash: done.hash, rotationCount: account!.rotationCount + 1 };
      } else {
        r = await api.rotatePasskey({ accountId: f.account, newCredentialId: bytesToHex(next.credentialId), newPublicKey: bytesToHex(next.publicKey), newRpId: f.rpId, recoveryCode: f.recoveryCode! });
      }
      const rec: WalletRecord = {
        meta: toMeta(next, f.account, { rpIdHashHex: account!.rpIdHashHex, guardian: account!.guardian, recoveryCode: f.recoveryCode ?? null, rotationCount: r.rotationCount, lastRotationTxHash: r.txHash }),
        privateKey: next.privateKey,
      };
      await saveWallet(rec);
      onWallet(rec);
      setOpened({ txHash: r.txHash, account: f.account });
    });

  const moveOut = () =>
    run("Reading the account", async () => {
      const { PaidmarkStellar, moveMoney } = await loadRescue();
      const chain = new PaidmarkStellar();
      setMoved(await moveMoney(chain, file!, to.trim(), setBusy));
      // The key this browser held for the account was replaced on the way.
      if (wallet?.meta.accountAddress === file!.account) {
        await forgetWallet();
        onWallet(null);
      }
    });

  const step = (n: number, title: string, children: ReactNode) => (
    <Card className="p-5 sm:p-6">
      <h2 className="text-[17px] font-semibold tracking-tight">
        <span className="mr-2 text-ink-faint">{n}</span>
        {title}
      </h2>
      <div className="mt-3 space-y-3">{children}</div>
    </Card>
  );

  return (
    <PageShell>
      <div className="space-y-5" data-testid="recover-view">
        <section>
          <h1 className="text-[28px] font-bold tracking-tight text-balance">Lost your device? Your account is still there.</h1>
          <p className="mt-2 max-w-[620px] text-[15px] leading-relaxed text-ink-soft">
            The account and its money live on Stellar, not on the phone. Your recovery file puts a new key on it, and the lost one stops working.
          </p>
        </section>

        {step(
          1,
          "Open your recovery file",
          <>
            {/* The browser's own file button speaks the language of the browser, not of this page. */}
            <label className="inline-flex cursor-pointer items-center rounded-lg border border-cobalt bg-cobalt px-4 py-2.5 text-[14px] font-semibold text-white hover:bg-blue-800 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-cobalt has-[:focus-visible]:ring-offset-2">
              Choose the file
              <input
                type="file"
                accept="application/json,.json"
                className="sr-only"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) void f.text().then(open);
                }}
                data-testid="recover-file"
              />
            </label>
            <details className="text-[13px]">
              <summary className="cursor-pointer font-semibold text-cobalt">Paste its text instead</summary>
              <textarea
                className={`${inputClass} mono mt-2 min-h-28 text-[12px]`}
                aria-label="Text of the recovery file"
                value={text}
                onChange={(e) => setText(e.target.value)}
                spellCheck={false}
                autoComplete="off"
                data-testid="recover-text"
              />
              <Button variant="secondary" className="mt-2" onClick={() => void open(text)} disabled={!text.trim() || busy !== null} testId="recover-read">
                Open it
              </Button>
            </details>
            <details className="text-[13px]">
              <summary className="cursor-pointer font-semibold text-cobalt">I only have a recovery code</summary>
              <div className="mt-2 space-y-2">
                <input className={`${inputClass} mono text-[12px]`} aria-label="Account address" placeholder="Account address, starts with C" value={byCode.account} onChange={(e) => setByCode({ ...byCode, account: e.target.value })} spellCheck={false} autoComplete="off" data-testid="recover-account-address" />
                <input className={`${inputClass} mono text-[12px]`} aria-label="Recovery code" placeholder="Recovery code, 32 characters" value={byCode.code} onChange={(e) => setByCode({ ...byCode, code: e.target.value })} spellCheck={false} autoComplete="off" data-testid="recover-code" />
                <Button
                  variant="secondary"
                  disabled={!byCode.account.trim() || !byCode.code.trim() || busy !== null}
                  onClick={() =>
                    void open(
                      recoveryFileText({
                        kind: "paidmark-recovery",
                        version: 1,
                        networkPassphrase: STELLAR_TESTNET.networkPassphrase,
                        account: byCode.account.trim(),
                        rpId: location.hostname,
                        recoveryCode: byCode.code.trim(),
                        createdAt: new Date().toISOString(),
                      }),
                    )
                  }
                  testId="recover-by-code"
                >
                  Open it
                </Button>
              </div>
            </details>
            {file && account && (
              <div className="rounded-lg border border-forest/25 bg-forest-wash px-3 py-2" data-testid="recover-account">
                <KV k="Account" v={<AddressLink address={file.account} />} />
                <KV k="Holds" v={<span className="font-semibold">{account.holds.map((h) => `${fromE7(h.amount, 2)} ${h.symbol}`).join(", ") || "no money right now"}</span>} />
                <KV k="New key put on by" v={file.recoveryKey ? "your file alone" : "Paidmark's helper, with your code"} />
              </div>
            )}
          </>,
        )}

        {file &&
          !moved &&
          step(
            2,
            "Open the account on this device",
            opened ? (
              <div className="rounded-lg border border-forest/25 bg-forest-wash p-4 text-[14px]" data-testid="recover-opened">
                <p className="font-semibold text-forest">You are back in.</p>
                <p className="mt-1 text-ink-soft">
                  Same address, same money, new key. <TxLink hash={opened.txHash} label="See it on the ledger" />
                </p>
                <a className="mt-3 inline-block font-semibold text-cobalt hover:underline" href={withMode("/?tab=passkey", mode)}>
                  Go to my account
                </a>
              </div>
            ) : (
              <>
                <p className="text-[14px] text-ink-soft">This device makes a new key for the account. The key on the lost device stops working at the same moment.</p>
                {other && (
                  <label className="flex items-start gap-3 rounded-lg border border-ochre/30 bg-ochre-wash p-3 text-[13px]" data-testid="recover-replace">
                    <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 accent-cobalt" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
                    <span>This browser already holds another account, {short(other, 6, 4)}. Replace it here. Save its recovery file first if you still need it.</span>
                  </label>
                )}
                <Button variant="cobalt" onClick={() => void openHere()} busy={busy === "Opening the account"} disabled={busy !== null || Boolean(other && !replace)} testId="recover-open">
                  Open my account here
                </Button>
              </>
            ),
          )}

        {file &&
          !opened &&
          file.recoveryKey &&
          step(
            moved ? 2 : 3,
            moved ? "The money is out" : "Or send the money somewhere else",
            moved ? (
              <div className="rounded-lg border border-forest/25 bg-forest-wash p-4 text-[14px]" data-testid="recover-moved">
                {moved.sent.map((s) => (
                  <p key={s.symbol}>
                    <span className="font-semibold text-forest">
                      {fromE7(s.amount, 2)} {s.symbol} sent.
                    </span>{" "}
                    <TxLink hash={s.txHash} label="See it on the ledger" />
                  </p>
                ))}
                {moved.failed.map((f) => (
                  <p key={f.symbol} className="text-brick">
                    {fromE7(f.amount, 2)} {f.symbol} stayed in the account: {f.reason}.
                  </p>
                ))}
              </div>
            ) : (
              <>
                <p className="text-[14px] text-ink-soft">
                  This needs nothing from Paidmark. Your browser talks to Stellar's public servers, and your recovery key signs and pays the network fee. The same file works on the command line, even if this website is gone.
                </p>
                <input className={`${inputClass} mono text-[12px]`} aria-label="Address that receives the money" placeholder="Stellar address, starts with G or C" value={to} onChange={(e) => setTo(e.target.value)} spellCheck={false} autoComplete="off" data-testid="recover-to" />
                <Button variant="secondary" onClick={() => void moveOut()} busy={busy?.startsWith("Replacing") || busy?.startsWith("Sending")} disabled={busy !== null || !to.trim() || account?.holds.length === 0} testId="recover-move">
                  Send everything there
                </Button>
              </>
            ),
          )}

        {busy && (
          <p className="text-[13px] text-ink-faint" aria-live="polite" data-testid="recover-busy">
            {busy}...
          </p>
        )}
        <ErrorNote error={error} />
      </div>
    </PageShell>
  );
}
