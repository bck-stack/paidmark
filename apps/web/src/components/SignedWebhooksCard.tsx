import { useCallback, useEffect, useState } from "react";
import { api, type WebhookEvent, type WebhookEventsInfo } from "../api";
import { useMode } from "../mode";
import { Badge, Button, Card, CardHeader, ErrorNote } from "./ui";

/**
 * Flips the lowest bit of the first invoiceId digit (`1003` becomes `1002`),
 * so the payload stays valid JSON but differs from the signed bytes by 1 byte.
 */
export function tamperOneByte(payloadJson: string): string {
  const m = /"invoiceId":(\d)/.exec(payloadJson);
  const at = m ? m.index + m[0].length - 1 : Math.floor(payloadJson.length / 2);
  return payloadJson.slice(0, at) + String.fromCharCode(payloadJson.charCodeAt(at) ^ 1) + payloadJson.slice(at + 1);
}

type Check = { kind: "valid" | "tampered"; valid: boolean; payload: string };

export function SignedWebhooksCard({ refreshKey }: { refreshKey?: string }) {
  const { mode, copy } = useMode();
  const w = copy.webhooks;
  const [info, setInfo] = useState<WebhookEventsInfo | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [check, setCheck] = useState<Check | null>(null);
  const [busy, setBusy] = useState<"emit" | "verify" | "tamper" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setInfo(await api.webhookEvents());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const events = info?.events ?? [];
  const selected: WebhookEvent | null = events.find((e) => e.id === selectedId) ?? events[0] ?? null;

  const run = async (kind: "emit" | "verify" | "tamper") => {
    setBusy(kind);
    setError(null);
    try {
      if (kind === "emit") {
        const r = await api.webhookTest();
        setSelectedId(r.event.id);
        setCheck(null);
        await load();
      } else if (selected) {
        const payload = kind === "tamper" ? tamperOneByte(selected.payloadJson) : selected.payloadJson;
        const r = await api.webhookVerify(payload, selected.signatureHeader);
        setCheck({ kind: kind === "tamper" ? "tampered" : "valid", valid: r.valid, payload });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const label = (t: string) => (mode === "plain" ? (w.eventLabels[t] ?? t) : t);
  const shownPayload = check && selected && check.payload !== selected.payloadJson ? check.payload : selected?.payloadJson;

  return (
    <Card>
      <CardHeader
        title="Signed Webhooks"
        subtitle={w.subtitle}
        right={
          <Button variant="cobalt" busy={busy === "emit"} onClick={() => void run("emit")} testId="webhook-emit">
            {w.emit}
          </Button>
        }
      />
      <div className="grid min-w-0 gap-5 px-5 py-4 text-[13px] lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]" data-testid="webhooks-card">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
            <span className="text-ink-faint">{w.keyLabel}</span>
            <span className="mono break-anywhere" data-testid="webhook-key-fingerprint">
              {info?.keyFingerprint ?? "..."}
            </span>
          </div>
          <ul className="mt-3 max-h-[240px] divide-y divide-line overflow-y-auto rounded-lg border border-line" data-testid="webhook-events">
            {events.length === 0 && <li className="px-3 py-3 text-ink-faint">{w.empty}</li>}
            {events.slice(0, 12).map((e) => (
              <li key={e.id}>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedId(e.id);
                    setCheck(null);
                  }}
                  aria-pressed={selected?.id === e.id}
                  className={`flex w-full min-w-0 items-center justify-between gap-2 px-3 py-2 text-left transition ${selected?.id === e.id ? "bg-cobalt-wash" : "hover:bg-paper"}`}
                >
                  <span className="min-w-0">
                    <span className={`block truncate font-semibold ${mode === "technical" ? "mono text-[12px]" : ""}`}>{label(e.eventType)}</span>
                    <span className="block truncate text-[11px] text-ink-faint">
                      #{e.invoiceId} at {e.timestamp.slice(11, 19)} UTC
                    </span>
                  </span>
                  {e.payloadJson.includes('"test":true') && <Badge>Test</Badge>}
                </button>
              </li>
            ))}
          </ul>
        </div>

        <div className="min-w-0 space-y-3">
          {selected ? (
            <>
              <p className="text-ink-soft break-anywhere">{selected.summary}</p>
              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">{w.signatureLabel}</div>
                <div className="mono mt-1 rounded-md bg-paper px-2.5 py-1.5 text-[11px] break-all" data-testid="webhook-signature">
                  {selected.signatureHeader}
                </div>
              </div>
              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">{w.payloadLabel}</div>
                <pre
                  className={`mono mt-1 max-h-[160px] overflow-y-auto rounded-md px-2.5 py-1.5 text-[11px] leading-relaxed whitespace-pre-wrap break-all ${check?.kind === "tampered" ? "bg-brick-wash" : "bg-paper"}`}
                  data-testid="webhook-payload"
                >
                  {shownPayload}
                </pre>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="forest" busy={busy === "verify"} onClick={() => void run("verify")} testId="webhook-verify">
                  {w.verify}
                </Button>
                <Button variant="secondary" busy={busy === "tamper"} onClick={() => void run("tamper")} testId="webhook-tamper">
                  {w.tamper}
                </Button>
                {check && (
                  <span data-testid="webhook-result">
                    <Badge tone={check.valid ? "forest" : "brick"}>{check.valid ? "VALID" : "INVALID"}</Badge>
                  </span>
                )}
              </div>
              {check && <p className={`text-[12px] ${check.valid ? "text-forest" : "text-brick"}`}>{check.valid ? w.validNote : w.invalidNote}</p>}
            </>
          ) : (
            <p className="text-ink-faint">{w.empty}</p>
          )}
          <ErrorNote error={error} />
        </div>
      </div>
    </Card>
  );
}
