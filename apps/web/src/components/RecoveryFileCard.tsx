import { useState } from "react";
import { recoveryFileName, recoveryFileText } from "@paidmark/sdk/browser";
import { recoveryFileOf } from "../passkeyAccount";
import { download } from "../receipts";
import { isTelegramMiniApp } from "../telegramWebApp";
import type { WalletRecord } from "../wallet";
import { Button, CopyButton } from "./ui";

/** Saves the file that opens this account on another device. Nothing when there is no file to save. */
export function RecoveryFileCard({ wallet, className = "" }: { wallet: WalletRecord; className?: string }) {
  const [saved, setSaved] = useState(false);
  const [tried, setTried] = useState(false);
  const file = recoveryFileOf(wallet.meta);
  if (!file) return null;
  const own = Boolean(file.recoveryKey);
  const text = recoveryFileText(file);
  return (
    <div className={`rounded-lg border p-4 ${own && !saved ? "border-ochre/30 bg-ochre-wash" : "border-line bg-paper"} ${className}`} data-testid="recovery-file">
      <p className="text-[14px] font-semibold">{own ? "Save your recovery file now" : "In case you lose this device"}</p>
      <p className="mt-1 text-[13px] text-ink-soft">
        {own
          ? "It is the only way back into this account from another device, and it is gone when you close this page. Whoever has the file can open the account, so keep it somewhere private."
          : "Save this file somewhere else. With it you open the same account, with the same money, on another device."}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          variant={own && !saved ? "primary" : "secondary"}
          onClick={() => {
            download(recoveryFileName(file), "application/json", text);
            // Telegram may drop a download without a word, so the reminder stays there.
            setSaved(!isTelegramMiniApp());
            setTried(true);
          }}
          testId="save-recovery-file"
        >
          {saved ? "Save it again" : "Save recovery file"}
        </Button>
        <CopyButton text={text} label="Copy its text" />
      </div>
      {tried && !saved && <p className="mt-2 text-[13px]" data-testid="recovery-file-check">No file on this device? Telegram did not pass it on. Copy its text and keep that.</p>}
    </div>
  );
}
