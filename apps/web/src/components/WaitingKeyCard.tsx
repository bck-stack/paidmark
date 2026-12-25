import { useCallback, useEffect, useRef, useState } from "react";
import type { RecoveryFile } from "@paidmark/sdk/browser";
import { dayTime } from "../format";
import { letKeyIn, waitText, type Reopened } from "../recovery";
import { dropWaitingKey, type WaitingKey } from "../wallet";
import { Button, ErrorNote, short } from "./ui";

/** The new key of this browser, waiting for its time. It goes on the account by itself while the page is open. */
export function WaitingKeyCard({ waiting, left, file, onDone, onDropped }: { waiting: WaitingKey; left: number; file: RecoveryFile | null; onDone: (r: Reopened) => void; onDropped: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tried = useRef(0);

  const finish = useCallback(async () => {
    tried.current = waiting.readyAt;
    setBusy(true);
    setError(null);
    try {
      onDone(await letKeyIn(waiting, file));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [waiting, file, onDone]);

  useEffect(() => {
    if (left === 0 && tried.current !== waiting.readyAt) void finish();
  }, [left, waiting, finish]);

  return (
    <div className="rounded-lg border border-cobalt/25 bg-cobalt-wash p-4 text-[14px]" data-testid="waiting-key">
      <p className="font-semibold text-cobalt" aria-live="polite">
        {busy ? "Putting your new key on the account..." : left > 0 ? `Your new key takes over in ${waitText(left)}.` : "Your new key can take over now."}
      </p>
      <p className="mt-1 text-[13px] text-ink-soft">
        Account {short(waiting.account, 6, 4)}, from {dayTime(waiting.readyAt)}. Until then the old key can stop it: that is the time an owner has when somebody else found the recovery file.
        {left > 150 ? " You may close this page. The key stays in this browser, so come back here with the same one." : ""}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        {left === 0 && !busy && (
          <Button variant="cobalt" onClick={() => void finish()} testId="waiting-key-finish">
            {error ? "Try again" : "Open my account here"}
          </Button>
        )}
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() => {
            void dropWaitingKey().then(onDropped);
          }}
          testId="waiting-key-drop"
        >
          Forget this key
        </Button>
      </div>
      <ErrorNote error={error} />
    </div>
  );
}
