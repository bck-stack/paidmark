import { useCallback, useEffect, useState } from "react";
import { api, type Notifications, type NotifiedEvent } from "../api";
import { useMode } from "../mode";
import { sha256Hex } from "../fileHash";
import { Badge, Button, ErrorNote, TxLink } from "./ui";

const LABEL: Record<string, string> = {
  "invoice.created": "Invoice created",
  "invoice.requoted": "Rate updated",
  "invoice.funded": "Client paid",
  "invoice.reconciled": "Client paid",
  "milestone.delivered": "Work delivered",
  "milestone.disputed": "Milestone disputed",
  "milestone.dispute_resolved": "Dispute resolved",
  "milestone.released": "Milestone paid out",
  "invoice.completed": "All paid out",
  "invoice.refunded": "Client refunded",
};

/** What the last try brought, and when the next one is due. */
export function tryNote(e: NotifiedEvent, now: number): string {
  const times = e.attempts === 1 ? "1 try" : `${e.attempts} tries`;
  if (e.deliveredAt) return e.attempts === 1 ? "told on the first try" : `told after ${times}`;
  if (e.attempts === 0) return "sending";
  const answer = e.lastStatus === null ? "no answer" : `answer ${e.lastStatus}`;
  if (e.stopped || !e.nextAttemptAt) return `${times}, ${answer}, stopped`;
  const wait = Math.max(0, Math.ceil((Date.parse(e.nextAttemptAt) - now) / 1000));
  const inWords = wait < 90 ? `${wait} s` : `${Math.round(wait / 60)} min`;
  return `${times}, ${answer}, next in ${inWords}`;
}

/** Compares the file the studio handed over with the SHA-256 it put on the ledger before the client paid it out. */
function FileCheck({ url, hash }: { url: string; hash: string }) {
  const [same, setSame] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    fetch(url)
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(sha256Hex)
      .then(
        (h) => live && setSame(h === hash),
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, [url, hash]);
  if (same === null) return null;
  return (
    <span className={`mt-0.5 block ${same ? "text-ink-soft" : "font-semibold text-brick"}`} title={hash} data-testid="file-check">
      {same ? "The file the studio signed for" : "Not the file the studio signed for"}
    </span>
  );
}

/**
 * What the ledger holds next to what the studio's server has been told. On a
 * demo invoice the server has a switch: a payment made while it is off still
 * opens the files once it is back, because events are read from the ledger.
 */
export function StudioServer({
  invoiceId,
  milestones,
  refreshKey,
  fileHashes = [],
}: {
  invoiceId: number;
  milestones: { label: string }[];
  refreshKey?: string;
  /** SHA-256 per milestone from the escrow, null before a delivery. */
  fileHashes?: (string | null | undefined)[];
}) {
  const { mode } = useMode();
  const [info, setInfo] = useState<Notifications | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    try {
      setInfo(await api.notifications(invoiceId));
      setNow(Date.now());
    } catch {
      // The next poll tries again; the page around it reports a server that is away.
    }
  }, [invoiceId]);

  useEffect(() => {
    void load();
    const t = setInterval(() => {
      if (!document.hidden) void load();
    }, 2_000);
    return () => clearInterval(t);
  }, [load, refreshKey]);

  if (!info?.delivery) return null;
  const { delivery, studio } = info;
  const act = async (fn: () => Promise<Notifications>) => {
    setBusy(true);
    setError(null);
    try {
      setInfo(await fn());
      setNow(Date.now());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const waiting = delivery.events.filter((e) => !e.deliveredAt);
  const plain = mode === "plain";
  const recovered = delivery.events.some((e) => e.deliveredAt && e.attempts > 1);

  return (
    <section className={`border-b border-line px-6 py-5 ${studio && !studio.online ? "bg-brick-wash" : ""}`} data-testid="studio-server">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <p className="text-[15px] font-bold">{studio ? "The studio's server" : `Server ${delivery.endpoint}`}</p>
          {studio && (
            <span data-testid="studio-state">
              <Badge tone={studio.online ? "forest" : "brick"}>{studio.online ? "Online" : "Offline"}</Badge>
            </span>
          )}
        </div>
        {studio ? (
          <Button variant={studio.online ? "secondary" : "forest"} busy={busy} onClick={() => void act(() => api.studioSwitch(invoiceId, !studio.online))} testId="studio-switch">
            {studio.online ? "Take it offline" : "Bring it back"}
          </Button>
        ) : (
          waiting.length > 0 && (
            <Button variant="secondary" busy={busy} onClick={() => void act(() => api.notificationsRetry(invoiceId))} testId="studio-retry">
              Send again now
            </Button>
          )
        )}
      </div>
      <p className="mt-1.5 text-[13px] text-ink-soft" data-testid="studio-note">
        {!studio
          ? plain
            ? "Every step of this invoice is sent there, signed, until it answers."
            : "Escrow events, read from the ledger and sent with an HMAC-SHA256 signature until a 2xx answer."
          : studio.online
            ? plain
              ? recovered
                ? "Nothing was lost. The payment waited on Stellar, and the server heard about it as soon as it was back."
                : "It hands over a file when it hears that its payment went out. Take it offline, approve a payment, and see what happens."
              : "It unlocks a file on milestone.released. Take it offline (503), release a milestone, and bring it back: events are read from the ledger, so none is lost."
            : waiting.length > 0
              ? "The payment is on Stellar. The server is down and does not know yet. Bring it back and the news arrives."
              : "Nobody answers there now. Approve a payment above: it goes through all the same."}
      </p>

      <ul className="mt-3 divide-y divide-line rounded-lg border border-line bg-white text-[13px]" data-testid="studio-events">
        {delivery.events.length === 0 && <li className="px-3 py-2.5 text-ink-faint">Waiting for the first step to appear on Stellar.</li>}
        {delivery.events.map((e) => (
          <li key={e.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 px-3 py-2">
            <span className="flex min-w-0 items-center gap-2">
              <span className="font-semibold">{plain ? (LABEL[e.type] ?? e.type) : <span className="mono text-[12px]">{e.type}</span>}</span>
              <TxLink hash={e.txHash} label="on Stellar" />
            </span>
            <span className={`num text-[12px] ${e.deliveredAt ? "text-forest" : "text-brick"}`}>{tryNote(e, now)}</span>
          </li>
        ))}
      </ul>

      {studio && (
        <div className="mt-3 grid grid-cols-2 gap-3" data-testid="studio-files">
          {milestones.map((m, i) =>
            studio.files.includes(i) ? (
              <a
                key={i}
                href={`/api/invoices/${invoiceId}/studio/files/${i}`}
                target="_blank"
                rel="noreferrer"
                className="min-w-0 rounded-lg border border-forest/40 bg-white p-2 text-[12px] hover:border-forest"
                data-testid={`studio-file-${i}`}
              >
                <img src={`/api/invoices/${invoiceId}/studio/files/${i}`} alt={`File of milestone ${i + 1}`} className="h-28 w-full rounded object-contain" />
                <span className="mt-1 block truncate font-semibold text-forest">{m.label}: open file</span>
                {fileHashes[i] && <FileCheck url={`/api/invoices/${invoiceId}/studio/files/${i}`} hash={fileHashes[i]} />}
              </a>
            ) : (
              <div key={i} className="min-w-0 rounded-lg border border-dashed border-line bg-paper p-2 text-[12px] text-ink-faint" data-testid={`studio-file-${i}`}>
                <div className="flex h-28 w-full items-center justify-center rounded bg-white/60 text-[13px]">Locked</div>
                <span className="mt-1 block truncate">{m.label}</span>
              </div>
            ),
          )}
        </div>
      )}
      {studio && studio.repeats > 0 && <p className="mt-2 text-[12px] text-ink-faint">Repeated messages recognised and ignored: {studio.repeats}</p>}
      <ErrorNote error={error} />
    </section>
  );
}
