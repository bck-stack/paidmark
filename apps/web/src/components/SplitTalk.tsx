import { useState } from "react";
import { fromE7 } from "@paidmark/sdk/browser";
import type { SplitSide } from "../api";
import { pct } from "../format";
import { Button } from "./ui";

/** The studio's and the client's part of `share` when the studio gets `studioBps`, rounded as the contract does. */
export function splitParts(share: bigint, studioBps: number): { studio: bigint; client: bigint } {
  const studio = (share * BigInt(studioBps)) / 10_000n;
  return { studio, client: share - studio };
}

/**
 * Both sides of a milestone look for a split they can live with. Each names
 * the studio's part; the same number from both moves the money at once, in
 * one transaction, without an arbiter.
 */
export function SplitTalk({
  side,
  share,
  symbol,
  mine,
  theirs,
  busy,
  waiting = false,
  onOffer,
}: {
  side: SplitSide;
  /** What the milestone is worth, in stroops. */
  share: bigint;
  symbol: string;
  mine: number | null;
  theirs: number | null;
  busy: string | null;
  /** The other side answers by itself in a moment. */
  waiting?: boolean;
  /** The studio's part in basis points; null takes the open offer back. */
  onOffer: (studioBps: number | null) => void;
}) {
  const [bps, setBps] = useState(mine ?? theirs ?? 5000);
  const other = side === "client" ? "studio" : "client";
  const money = (v: bigint) => `${fromE7(v, 2)} ${symbol}`;
  const parts = splitParts(share, bps);
  const asked = theirs === null ? null : splitParts(share, theirs);
  const own = (p: { studio: bigint; client: bigint }) => (side === "client" ? `${money(p.client)} back to you, ${money(p.studio)} to the studio` : `${money(p.studio)} to you, ${money(p.client)} back to the client`);

  return (
    <div className="space-y-3 rounded-lg border border-line bg-paper p-3" data-testid="split-talk">
      <p className="text-[13px] font-semibold">Settle it between the two of you</p>
      {asked && theirs !== mine && (
        <div className="rounded-lg border border-cobalt/25 bg-white p-3" data-testid="split-theirs">
          <p className="text-[13px]">
            The {other} would accept <strong className="num">{own(asked)}</strong>.
          </p>
          <Button className="mt-2" variant="cobalt" onClick={() => onOffer(theirs)} busy={busy === "accept-split"} disabled={busy !== null} testId="split-accept">
            Accept and settle now
          </Button>
        </div>
      )}
      <label className="block text-[13px]">
        <span className="text-ink-soft">
          {side === "client" ? "What is the work worth to you?" : "What would you accept?"} The studio gets <strong className="num text-ink">{pct(bps)}</strong>:
        </span>
        <input type="range" min={0} max={10_000} step={500} value={bps} onChange={(e) => setBps(Number(e.target.value))} className="mt-2 block w-full accent-cobalt" aria-label="The studio's part in percent" aria-valuetext={own(parts)} data-testid="split-range" />
        <span className="num mt-1 block font-semibold" data-testid="split-parts">
          {own(parts)}
        </span>
      </label>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={() => onOffer(bps)} busy={busy === "offer-split"} disabled={busy !== null || bps === mine} testId="split-offer">
          {mine === null ? "Offer this split" : bps === mine ? "This is your offer" : "Change my offer"}
        </Button>
        {mine !== null && (
          <Button variant="ghost" onClick={() => onOffer(null)} busy={busy === "drop-split"} disabled={busy !== null} testId="split-withdraw">
            Take my offer back
          </Button>
        )}
      </div>
      <p className="text-[12px] text-ink-faint" aria-live="polite" data-testid="split-note">
        {mine === null
          ? `When you and the ${other} name the same split, the contract pays both sides in the same moment. An offer costs nothing and can be taken back.`
          : waiting
            ? `The ${other} has your offer and is answering.`
            : theirs === null
              ? `Your offer is on the ledger. If the ${other} accepts it, the money moves at once.`
              : `You offered ${pct(mine)}, the ${other} asks for ${pct(theirs)}. Nothing moves until both numbers are the same.`}
      </p>
    </div>
  );
}
