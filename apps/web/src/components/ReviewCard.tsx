import { useEffect, useState } from "react";
import { splitAmount } from "@paidmark/sdk/browser";
import { api, type InvoiceView, type MilestoneReview, type Notifications } from "../api";
import { pct } from "../format";
import { useAmount, useMode } from "../mode";
import { download, payLink } from "../receipts";
import type { ReleaseSigner } from "../signer";
import { DeliveredWork } from "./DeliveredWork";
import { SplitTalk } from "./SplitTalk";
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
 * milestone until it is settled: by a split both sides name, by the arbiter
 * if the invoice has one, or by the deadline. On a demo invoice the studio
 * answers offers by itself and the visitor may also play the arbiter.
 */
export function ReviewCard({
  inv,
  review,
  index,
  demoStudio,
  demoArbiter,
  signer,
  isArbiter,
  busy,
  releaseLabel,
  releaseNote,
  onApprove,
  onDispute,
  onDecide,
  onOffer,
  onSeal,
  onSettle,
  onReload,
}: {
  inv: InvoiceView;
  review: MilestoneReview | null;
  index: number;
  /** The demo studio is the contractor of this invoice. */
  demoStudio: boolean;
  /** The invoice names this service's test arbiter, whose key the visitor may use. */
  demoArbiter: boolean;
  signer: ReleaseSigner;
  /** This browser holds the passkey of the arbiter the invoice names. */
  isArbiter: boolean;
  busy: string | null;
  releaseLabel: string;
  releaseNote: string;
  onApprove: () => void;
  onDispute: () => void;
  onDecide: (payStudio: boolean) => void;
  onOffer: (studioBps: number | null) => void;
  onSeal: (studioBps: number | null) => void;
  /** Applies the split the invoice names, once the deadline of the dispute has passed. */
  onSettle: () => void;
  onReload: () => void;
}) {
  const plain = useMode().mode === "plain";
  const amount = useAmount();
  const [info, setInfo] = useState<Notifications | null>(null);
  const [looks, setLooks] = useState(0);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = Number(inv.id);
  const delivered = !!review && review.delivered_at !== "0";
  const disputed = delivered && review.disputed;
  const studio = demoStudio ? (info?.studio ?? null) : null;
  const waiting = !!studio && !delivered;
  const mine = review?.payer_offer ?? null;
  const theirs = review?.contractor_offer ?? null;
  // The demo studio's server hears of an offer and answers it, half at least.
  const answering = !!studio && disputed && ((mine !== null && (theirs === null || mine > theirs)) || !!review?.payer_sealed);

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

  const expecting = waiting || answering;
  useEffect(() => setLooks(0), [index, expecting]);
  useEffect(() => {
    if (!expecting || looks >= GIVE_UP_AFTER) return;
    const t = setTimeout(() => {
      setLooks((n) => n + 1);
      if (!document.hidden) onReload();
    }, WAIT_MS);
    return () => clearTimeout(t);
  }, [expecting, looks, onReload]);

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
  const money = (stroops: bigint) => `${amount(stroops, 2)} ${inv.pay_symbol}`;
  // An arbiter with a classic account signs in the Varial (Freighter) extension, so the page cannot know who is looking.
  const mayDecide = demoArbiter || (!!inv.arbiter && (isArbiter || inv.arbiter.startsWith("G")));
  const ownKey = signer === "wallet" || signer === "stellar";
  const settleBy = Number(review?.dispute_timeout_at ?? 0);
  const lapsed = disputed && settleBy > 0 && now >= settleBy;
  const undecided = `${pct(inv.undecided_bps)} goes to the studio and ${pct(10_000 - inv.undecided_bps)} back to ${ownKey ? "you" : "the client"}`;

  return (
    <div className="space-y-3" data-testid="review-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[15px] font-bold">
          {disputed ? (ownKey ? `You disputed "${label}"` : `The client disputed "${label}"`) : delivered ? `"${label}" was delivered. Is it right?` : `Waiting for "${label}"`}
        </p>
        <span data-testid="review-state">
          <Badge tone={disputed ? "brick" : delivered ? "ochre" : "muted"}>{lapsed ? "Time to settle is over" : disputed ? `Disputed, ${timeLeft(settleBy - now)} to settle` : reviewOpen ? `${timeLeft(endsAt - now)} left` : delivered ? "Review time is over" : "Not delivered yet"}</Badge>
        </span>
      </div>

      {delivered && <DeliveredWork key={`work-${index}`} id={id} index={index} label={label} symbol={inv.pay_symbol} review={review} arbiter={disputed && isArbiter} />}
      {delivered && review.file_hash && !plain && (
        <p className="mono text-[11px] break-all text-ink-faint" data-testid="review-hash">
          mark_milestone_delivered, SHA-256 {review.file_hash}
        </p>
      )}

      <p className="text-[13px] text-ink-soft" data-testid="review-note">
        {disputed
          ? lapsed
            ? `Nobody settled it in time, so the terms of this invoice apply: of ${money(share)}, ${undecided}.`
            : `${money(share)} stays locked while the two sides settle it.${inv.arbiter ? ` ${demoArbiter ? "The demo arbiter" : `The arbiter you both know, ${inv.arbiter.slice(0, 5)}...${inv.arbiter.slice(-4)},`} can decide too.` : " This invoice has no arbiter."} If nothing is settled in ${timeLeft(settleBy - now)}, ${undecided}.`
          : reviewOpen
            ? `${review.key_hash ? `Approve, and the file opens on your device. It checks every piece, and ${money(share)} goes out when all are as promised.` : `Approve, and ${money(share)} goes out now.`} If something is wrong, say so within this time and the money stays locked. Without an answer the studio may collect it afterwards.`
            : delivered
              ? `Nobody objected in time, so ${money(share)} may go to the studio now.`
              : waiting && looks < GIVE_UP_AFTER
                ? "The studio has heard about your payment and is handing in its work. Your money stays in the escrow until you approve."
                : "Your money stays in the escrow until you approve. You do not have to wait for the delivery notice if you already have the work."}
      </p>

      {lapsed && (
        <div data-testid="lapsed">
          <Button variant="cobalt" onClick={onSettle} busy={busy === "settle"} disabled={busy !== null} testId="settle-dispute">
            Split it now, as the invoice says
          </Button>
          <p className="mt-1.5 text-[12px] text-ink-faint">Anyone may press this. It needs no signature and can only pay the two sides of this invoice.</p>
        </div>
      )}
      {disputed && !lapsed && ownKey && <SplitTalk key={index} id={id} index={index} side="client" share={share} symbol={inv.pay_symbol} review={review} busy={busy} waiting={answering && looks < GIVE_UP_AFTER} onOffer={onOffer} onSeal={onSeal} onReload={onReload} />}
      {disputed ? (
        mayDecide && !lapsed && (
          <div className="rounded-lg border border-line bg-paper p-3" data-testid="arbiter">
            <p className="text-[13px] font-semibold">{demoArbiter ? "Or play the arbiter. How do you decide?" : "For the arbiter of this invoice"}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button variant="cobalt" onClick={() => onDecide(false)} busy={busy === "decide-client"} disabled={busy !== null} testId="arbiter-client">
                The client is right: refund {money(share)}{held > share ? ` and the ${money(held - share)} of the open milestones` : ""}
              </Button>
              <Button variant="secondary" onClick={() => onDecide(true)} busy={busy === "decide-studio"} disabled={busy !== null} testId="arbiter-studio">
                The studio is right: pay {money(share)}
              </Button>
            </div>
            {held > share && (
              <p className="mt-2 text-[12px] text-ink-soft" data-testid="arbiter-scope">
                The dispute is about {money(share)}. A decision for the client ends the invoice, so what is still locked for later milestones goes back as well.
              </p>
            )}
            <p className="mt-2 text-[12px] text-ink-faint">{demoArbiter ? "On this demo the arbiter's test key signs what you choose. On a real invoice the client and the studio cannot press these." : "Only the signature of that address counts. Nobody else can decide, not even this service."}</p>
          </div>
        )
      ) : (
        <div>
          <div className="flex flex-wrap gap-2">
            {/* Paying before anything arrived is possible, never the first thing on offer. */}
            <Button variant={delivered ? "cobalt" : "secondary"} onClick={onApprove} busy={busy?.startsWith("Milestone") ?? false} disabled={busy !== null || signer === null} testId="checkout-release">
              {delivered || !plain ? releaseLabel : `I already have the work, pay ${money(share)}`}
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
            {disputed ? "The money stays locked until this is settled. Get a message when the studio answers or money moves." : delivered ? "The money goes to the studio if nobody answers in time." : "Get a message when the work arrives, and again whenever money moves."}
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
