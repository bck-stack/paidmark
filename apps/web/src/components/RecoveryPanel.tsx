import { useCallback, useState } from "react";
import { STELLAR_TESTNET, bytesToHex, type RecoveryFile } from "@paidmark/sdk/browser";
import type { PasskeyAccountInfo } from "../api";
import { dayTime } from "../format";
import { useMode, withMode } from "../mode";
import { askForKey, stopRecovery, useWaitingKey, waitText, type Reopened } from "../recovery";
import { createInstantPasskey, dropWaitingKey, type WalletRecord } from "../wallet";
import { AddressLink, Badge, Button, CopyButton, ErrorNote, KV, TxLink, inputClass, short } from "./ui";
import { WaitingKeyCard } from "./WaitingKeyCard";

/** On the account's own page: tries out the recovery, and stops one that somebody else has asked for. */
export function RecoveryPanel({ wallet, onChain, onWallet, reread }: { wallet: WalletRecord; onChain: PasskeyAccountInfo | null; onWallet: (w: WalletRecord) => void; reread: () => void }) {
  const { mode } = useMode();
  const plain = mode === "plain";
  const { waiting, setWaiting, left } = useWaitingKey();
  const [code, setCode] = useState(wallet.meta.recoveryCode ?? "");
  const [busy, setBusy] = useState<"ask" | "stop" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ txHash: string | null; from: string; to: string } | null>(null);
  const [stopped, setStopped] = useState<string | null>(null);

  const run = async (what: "ask" | "stop", fn: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const ask = () =>
    run("ask", async () => {
      setDone(null);
      setStopped(null);
      const file: RecoveryFile = {
        kind: "paidmark-recovery",
        version: 1,
        networkPassphrase: STELLAR_TESTNET.networkPassphrase,
        account: wallet.meta.accountAddress,
        rpId: wallet.meta.rpId,
        recoveryCode: code.trim(),
        createdAt: wallet.meta.createdAt,
      };
      const key = { ...(await createInstantPasskey()), rpId: wallet.meta.rpId };
      setWaiting(await askForKey(file, key, { rpIdHashHex: wallet.meta.rpIdHashHex ?? null, guardian: wallet.meta.guardian ?? null }));
      reread();
    });

  const stop = () =>
    run("stop", async () => {
      const r = await stopRecovery(wallet);
      if (mine) {
        await dropWaitingKey();
        setWaiting(null);
      }
      setStopped(r.txHash);
      reread();
    });

  const finished = useCallback(
    (r: Reopened) => {
      setDone({ txHash: r.txHash, from: wallet.meta.credentialIdHex, to: r.wallet.meta.credentialIdHex });
      setWaiting(null);
      onWallet(r.wallet);
    },
    [wallet.meta.credentialIdHex, onWallet, setWaiting],
  );

  const mine = waiting?.account === wallet.meta.accountAddress;
  const asked = onChain?.recovery ?? null;
  const strange = asked && !(mine && asked.publicKeyHex === bytesToHex(waiting.key.publicKey)) ? asked : null;
  const own = onChain && !onChain.guardianIsApiGuardian;

  return (
    <div className="mt-5 rounded-lg border border-ochre/30 bg-ochre-wash p-4" data-testid="recovery-panel">
      <p className="text-[14px] font-bold">{plain ? "Lost Device? Recover Account" : "Lost Device? Recover Account (CAP-71 Guardian)"}</p>
      <p className="mt-1 text-[12px] text-ink-soft">
        {plain
          ? `Asks for a new key on the account. It takes over after ${onChain ? waitText(onChain.recoveryDelaySecs) : "the waiting time"}, and until then your current key can stop it. The address and the money stay where they are, and you pay no fee.`
          : `The guardian authorizes propose_recovery through delegate_auth (ADDRESS_WITH_DELEGATES credentials). After recovery_delay_secs (${onChain?.recoveryDelaySecs ?? "..."} s) anyone may call finish_recovery; until then the current passkey may call cancel_recovery. The C... address never changes.`}
      </p>
      {strange && (
        <div className="mt-3 rounded-lg border border-brick/30 bg-brick-wash p-3 text-[13px]" role="alert" data-testid="recovery-strange">
          <p className="font-semibold text-brick">Somebody has asked for another key on this account.</p>
          <p className="mt-1 text-ink-soft">It takes over at {dayTime(strange.readyAt)}. If that was not you on another device, stop it now and make a new account: your recovery file is in other hands.</p>
        </div>
      )}
      {mine && (
        <div className="mt-3">
          <WaitingKeyCard waiting={waiting} left={left} file={null} onDone={finished} onDropped={() => setWaiting(null)} />
        </div>
      )}
      {asked && (
        <Button variant="primary" className="mt-3" onClick={() => void stop()} busy={busy === "stop"} disabled={busy !== null} testId="recovery-stop">
          {plain ? "Stop it with my current key" : "cancel_recovery with the current passkey"}
        </Button>
      )}
      {stopped && (
        <p className="mt-3 text-[13px] text-forest" data-testid="recovery-stopped">
          <span className="font-semibold">Stopped.</span> The account keeps its key. <TxLink hash={stopped} label="See it on the ledger" />
        </p>
      )}
      {own ? (
        <p className="mt-2 text-[13px]" data-testid="own-guardian">
          Only your recovery file can ask for a new key, not this server.{" "}
          <a className="font-semibold text-cobalt hover:underline" href={withMode("/?view=recover", mode)}>
            Open the file
          </a>
        </p>
      ) : (
        !mine && (
          <>
            <label className="mt-3 block text-[12px] font-semibold text-ink-soft" htmlFor="recovery-code">
              Recovery code {wallet.meta.recoveryCode ? "(saved in this browser; keep a copy elsewhere)" : "(paste the code you saved)"}
            </label>
            <div className="mt-1 flex flex-wrap gap-2">
              <input id="recovery-code" className={`${inputClass} mono min-w-0 flex-1 basis-56 text-[12px]`} value={code} onChange={(e) => setCode(e.target.value)} placeholder="32 hex characters" spellCheck={false} autoComplete="off" data-testid="recovery-code" />
              {wallet.meta.recoveryCode && <CopyButton text={wallet.meta.recoveryCode} label="Copy code" />}
            </div>
            <Button variant="primary" className="mt-3" onClick={() => void ask()} busy={busy === "ask"} disabled={busy !== null || !/^[0-9a-fA-F]{32}$/.test(code.trim())} testId="recover-account">
              {plain ? "Ask for a new key" : "propose_recovery through the guardian"}
            </Button>
          </>
        )
      )}
      <ErrorNote error={error} />
      {done && (
        <div className="mt-3 rounded-lg border border-forest/25 bg-forest-wash p-3 text-[13px]" data-testid="rotation-result">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="forest">{plain ? "ACCOUNT RECOVERED" : "PASSKEY REPLACED ON-CHAIN"}</Badge>
            {done.txHash && <TxLink hash={done.txHash} label="View on Stellar Expert" />}
          </div>
          <div className="mt-2 divide-y divide-forest/15">
            <KV k="Account (unchanged)" v={<AddressLink address={wallet.meta.accountAddress} />} />
            <KV k="New key id" v={<span className="mono text-[12px]">{short(done.to, 8, 6)}</span>} />
            <KV k="Old key id (no longer works)" v={<span className="mono text-[12px]">{short(done.from, 8, 6)}</span>} />
            <KV k="Fee paid by you" v={<span className="font-semibold text-forest">0 XLM</span>} />
          </div>
        </div>
      )}
    </div>
  );
}
