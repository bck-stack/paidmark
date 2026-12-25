import { useEffect, useState } from "react";
import { bytesToHex } from "@paidmark/sdk/browser";
import { api, type PasskeyAccountInfo } from "../api";
import { dayTime } from "../format";
import { loadWaitingKey, type WalletRecord } from "../wallet";
import { useMode, withMode } from "../mode";

/** How often an open page looks again. */
const LOOK_MS = 60_000;

/** On every page of an account's owner: somebody has asked for another key, and there is still time to stop it. */
export function RecoveryAlarm({ wallet }: { wallet: WalletRecord | null }) {
  const { mode } = useMode();
  const [asked, setAsked] = useState<PasskeyAccountInfo["recovery"]>(null);
  const account = wallet?.meta.guardian ? wallet.meta.accountAddress : null;
  useEffect(() => {
    setAsked(null);
    if (!account) return;
    let live = true;
    const look = () => {
      if (document.visibilityState === "hidden") return;
      void Promise.all([api.passkeyInfo(account), loadWaitingKey()]).then(
        ([info, mine]) => live && setAsked(info.recovery && info.recovery.publicKeyHex !== (mine && bytesToHex(mine.key.publicKey)) ? info.recovery : null),
        () => undefined,
      );
    };
    look();
    // The request may come while the page is open, or while the phone was in a pocket.
    const timer = setInterval(look, LOOK_MS);
    document.addEventListener("visibilitychange", look);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", look);
    };
  }, [account]);
  if (!asked) return null;
  return (
    <div className="border-b border-brick/30 bg-brick-wash px-4 py-2.5 text-center text-[13px]" role="alert" data-testid="recovery-alarm">
      <span className="font-semibold text-brick">Somebody has asked for another key on your account.</span> It takes over at {dayTime(asked.readyAt)}. If that was not you, stop it.{" "}
      <a className="font-semibold text-cobalt underline" href={withMode("/?tab=passkey", mode)}>
        Open my account
      </a>
    </div>
  );
}
