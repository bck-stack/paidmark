import { useEffect, useState } from "react";
import { fromE7, splitAmount } from "@paidmark/sdk/browser";
import { api, type InvoiceView, type MilestoneReview, type Notifications } from "../api";
import { useMode } from "../mode";
import { download, payLink } from "../receipts";
import type { ReleaseSigner } from "../signer";
import { DeliveredWork } from "./DeliveredWork";
import { Badge, Button, ErrorNote } from "./ui";

/** "6 days 23 hours", "3 hours", "12 minutes". */
export function timeLeft(seconds: number): string {
  const unit = (n: number, name: string) => `${n} ${name}${n === 1 ? "" : "s"}`;
  const s = Math.max(0, seconds);
  if (s >= 86_400) {
    const hours = Math.floor((s % 86_400) / 3_600);
    return unit(Math.floor(s / 86_400), "day") + (hours ? ` ${unit(hours, "hour")}` : "");
  }
  return s >= 3_600 ? unit(Math.floor(s / 3_600), "hour") : unit(Math.max(1, Math.floor(s / 60)), "minute");
}

const LINK_BUTTON = "inline-flex items-center rounded-lg border border-line bg-white px-3 py-1.5 text-[13px] font-semibold text-ink hover:border-cobalt";

/** A calendar entry (RFC 5545) for the last hour of the review with an alarm a day earlier, for a client without Telegram. */
export function reviewReminder(id: number, label: string, endsAt: number, link: string): string {
  const stamp = (s: number) => new Date(s * 1000).toISOString().replace(/[-:]|\.\d+/g, "");
  const text = (s: string) => s.replace(/[\\;,]/g, "\\$&").replace(/\r?\n/g, " ");
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Paidmark//Review deadline//EN",
    "BEGIN:VEVENT",
    `UID:invoice-${id}-${endsAt}@paidmark`,
    `DTSTAMP:${stamp(Math.floor(Date.now() / 1000))}`,
    `DTSTART:${stamp(endsAt - 3_600)}`,
    `DTEND:${stamp(endsAt)}`,
    `SUMMARY:${text(`Last hour to answer: "${label}", invoice #${id}`)}`,
    `DESCRIPTION:${text(`Approve the work or say that something is wrong: ${link}`)}`,
    `URL:${link}`,
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    "DESCRIPTION:Paidmark review ends tomorrow",
    "TRIGGER:-P1D",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

/** How often the page looks for the demo studio's delivery, and when it offers to ask for it. */
const WAIT_MS = 3_000;
const OFFER_AFTER = 7;
const GIVE_UP_AFTER = 40;

/**
 * The client's side of a paid invoice: what was delivered, how long there is
 * to answer, and both answers next to each other. A dispute freezes the
 * milestone until the arbiter decides; on a demo invoice the visitor may play
 * the arbiter, so both endings can be seen at once.
 */
export function ReviewCard({
  inv,
  review,
  index,
  demoStudio,
  signer,
  isArbiter,
  busy,
  releaseLabel,
  releaseNote,
  onApprove,
  onDispute,
  onDecide,
  onReload,
}: {
  inv: InvoiceView;
  review: MilestoneReview | null;
  index: number;
  /** The demo studio is the contractor of this invoice. */
  demoStudio: boolean;
  signer: ReleaseSigner;
  /** This browser holds the passkey of the arbiter the invoice names. */
  isArbiter: boolean;
  busy: string | null;
  releaseLabel: string;
  releaseNote: string;
  onApprove: () => void;
  onDispute: () => void;
  onDecide: (payStudio: boolean) => void;
  onReload: () => void;
}) {
  const plain = useMode().mode === "plain";
  const [info, setInfo] = useState<Notifications | null>(null);
  const [looks, setLooks] = useState(0);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = Number(inv.id);
  const delivered = !!review && review.delivered_at !== "0";
  const disputed = delivered && review.disputed;
  const studio = demoStudio ? (info?.studio ?? null) : null;
  const preview = delivered && !!studio && (studio.delivered ?? []).includes(index);
  const waiting = !!studio && !delivered;

  useEffect(() => {
    let live = true;
    const read = () => api.notifications(id).then((n) => live && setInfo(n), () => undefined);
    void read();
    // The studio's own record follows the ledger by a moment.
    const t = demoStudio && delivered ? setTimeout(() => void read(), 2_500) : undefined;
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [id, index, delivered, demoStudio]);

  useEffect(() => setLooks(0), [index, waiting]);
  useEffect(() => {
    if (!waiting || looks >= GIVE_UP_AFTER) return;
    const t = setTimeout(() => {
      setLooks((n) => n + 1);
      if (!document.hidden) onReload();
    }, WAIT_MS);
    return () => clearTimeout(t);
  }, [waiting, looks, onReload]);

  const ask = async () => {
    setAsking(true);
    setError(null);
    try {
      await api.studioDeliver(id);
      onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setAsking(false);
    }
  };

  const label = inv.milestones[index]?.label ?? `Milestone ${index + 1}`;
  const now = Math.floor(Date.now() / 1000);
  const endsAt = Number(review?.review_ends_at ?? 0);
  const reviewOpen = delivered && !disputed && now < endsAt;
  const share = splitAmount(BigInt(inv.funded_amount), inv.milestones.map((m) => m.bps))[index] ?? 0n;
  const held = BigInt(inv.funded_amount) - BigInt(inv.released_amount) - BigInt(inv.refunded_amount);
  const money = (stroops: bigint) => `${fromE7(stroops, 2)} ${inv.pay_symbol}`;
  // An arbiter with a classic account signs in the Freighter extension, so the page cannot know who is looking.
  const mayDecide = inv.arbiter ? isArbiter || inv.arbiter.startsWith("G") : demoStudio;
  const ownKey = signer === "wallet" || signer === "stellar";

  return (
    <div className="space-y-3" data-testid="review-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[15px] font-bold">
          {disputed ? (ownKey ? `You disputed "${label}"` : `The client disputed "${label}"`) : delivered ? `"${label}" was delivered. Is it right?` : `Waiting for "${label}"`}
        </p>
        <span data-testid="review-state">
          <Badge tone={disputed ? "brick" : delivered ? "ochre" : "muted"}>{disputed ? "Disputed" : reviewOpen ? `${timeLeft(endsAt - now)} left` : delivered ? "Review time is over" : "Not delivered yet"}</Badge>
        </span>
      </div>

      {preview && (
        <img src={`/api/invoices/${id}/studio/previews/${index}`} alt={`Preview of ${label}`} className="w-full max-w-[340px] rounded-lg border border-line bg-white" data-testid="review-preview" />
      )}
      {delivered && !studio && <DeliveredWork id={id} index={index} label={label} ledgerHash={review.file_hash ?? null} released={false} />}
      {delivered && review.file_hash && !plain && (
        <p className="mono text-[11px] break-all text-ink-faint" data-testid="review-hash">
          mark_milestone_delivered, SHA-256 {review.file_hash}
        </p>
      )}

      <p className="text-[13px] text-ink-soft" data-testid="review-note">
        {disputed
          ? `${money(held)} stays locked. Nobody can take it until ${inv.arbiter ? `the arbiter you both know, ${inv.arbiter.slice(0, 5)}...${inv.arbiter.slice(-4)},` : "the arbiter"} has decided.${demoStudio && !inv.arbiter ? "" : " Without a decision within 14 days, a refund opens again when the invoice expires."}`
          : reviewOpen
            ? `Approve, and ${money(share)} goes out now. If something is wrong, say so within this time and the money stays locked. Without an answer the studio may collect it afterwards.`
            : delivered
              ? `Nobody objected in time, so ${money(share)} may go to the studio now.`
              : waiting && looks < GIVE_UP_AFTER
                ? "The studio has heard about your payment and is handing in its work. Your money stays in the escrow until you approve."
                : "Your money stays in the escrow until you approve. You do not have to wait for the delivery notice if you already have the work."}
      </p>

      {disputed ? (
        mayDecide && (
          <div className="rounded-lg border border-line bg-paper p-3" data-testid="arbiter">
            <p className="text-[13px] font-semibold">{inv.arbiter ? "For the arbiter of this invoice" : "Now play the arbiter. How do you decide?"}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button variant="cobalt" onClick={() => onDecide(false)} busy={busy === "decide-client"} disabled={busy !== null} testId="arbiter-client">
                The client is right: refund {money(held)}
              </Button>
              <Button variant="secondary" onClick={() => onDecide(true)} busy={busy === "decide-studio"} disabled={busy !== null} testId="arbiter-studio">
                The studio is right: pay {money(share)}
              </Button>
            </div>
            <p className="mt-2 text-[12px] text-ink-faint">{inv.arbiter ? "Only the signature of that address counts. Nobody else can decide, not even this service." : "On this demo the arbiter's test key signs what you choose. On a real invoice the client and the studio cannot press these."}</p>
          </div>
        )
      ) : (
        <div>
          <div className="flex flex-wrap gap-2">
            <Button variant="cobalt" onClick={onApprove} busy={busy?.startsWith("Milestone") ?? false} disabled={busy !== null || signer === null} testId="checkout-release">
              {releaseLabel}
            </Button>
            {reviewOpen && ownKey && (
              <Button variant="secondary" onClick={onDispute} busy={busy === "dispute"} disabled={busy !== null} testId="checkout-dispute">
                Something is wrong
              </Button>
            )}
          </div>
          <p className="mt-1.5 text-[12px] text-ink-faint" data-testid="checkout-release-note">
            {releaseNote}
          </p>
          {reviewOpen && signer === "demo" && (
            <p className="mt-1 text-[12px] text-ink-faint" data-testid="dispute-own-key">
              Only the client who paid can object. This invoice was paid with the demo key; pay one with your own passkey to try that side.
            </p>
          )}
        </div>
      )}

      {waiting && looks >= OFFER_AFTER && (
        <Button variant="ghost" onClick={() => void ask()} busy={asking} disabled={busy !== null} testId="ask-studio">
          Ask the studio to deliver now
        </Button>
      )}
      {(info?.follow || reviewOpen) && (
        <div className="rounded-lg border border-line bg-paper p-3" data-testid="keep-me-posted">
          <p className="text-[13px] font-semibold">{delivered && !disputed ? "Do not miss your answer" : "You can close this page"}</p>
          <p className="mt-0.5 text-[12px] text-ink-soft">
            {disputed ? "The money stays locked while the arbiter decides. Get a message when it moves." : delivered ? "The money goes to the studio if nobody answers in time." : "Get a message when the work arrives, and again whenever money moves."}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {info?.follow && (
              <a className={LINK_BUTTON} href={info.follow} target="_blank" rel="noreferrer" data-testid="follow-telegram">
                Tell me in Telegram
              </a>
            )}
            {reviewOpen && (
              <button type="button" className={LINK_BUTTON} onClick={() => download(`paidmark-invoice-${id}.ics`, "text/calendar", reviewReminder(id, label, endsAt, payLink(id)))} data-testid="review-calendar">
                Put the deadline in my calendar
              </button>
            )}
          </div>
        </div>
      )}
      <ErrorNote error={error} />
    </div>
  );
}
