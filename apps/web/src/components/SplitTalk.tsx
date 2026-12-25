import { useState } from "react";
import type { MilestoneReview, SplitSide } from "../api";
import { pct } from "../format";
import { useAmount } from "../mode";
import { ownSeal, useSealOpening } from "../sealedOffers";
import { Button, ErrorNote } from "./ui";

/** The studio's and the client's part of `share` when the studio gets `studioBps`, rounded as the contract does. */
export function splitParts(share: bigint, studioBps: number): { studio: bigint; client: bigint } {
  const studio = (share * BigInt(studioBps)) / 10_000n;
  return { studio, client: share - studio };
}

/**
 * Both sides of a milestone look for a split they can live with. Each names
 * the studio's part; the same number from both moves the money at once, in
 * one transaction, without an arbiter. A sealed offer hides the number until
 * the other side has fixed one too; if the two overlap, the middle is paid.
 */
export function SplitTalk({
  id,
  index,
  side,
  share,
  symbol,
  review,
  busy,
  waiting = false,
  onOffer,
  onSeal,
  onReload,
}: {
  id: number;
  index: number;
  side: SplitSide;
  /** What the milestone is worth, in stroops. */
  share: bigint;
  symbol: string;
  review: MilestoneReview | null;
  busy: string | null;
  /** The other side answers by itself in a moment. */
  waiting?: boolean;
  /** The studio's part in basis points; null takes the open offer back. */
  onOffer: (studioBps: number | null) => void;
  /** Seals the studio's part; null withdraws the seal. */
  onSeal: (studioBps: number | null) => void;
  onReload: () => void;
}) {
  const mine = (side === "client" ? review?.payer_offer : review?.contractor_offer) ?? null;
  const theirs = (side === "client" ? review?.contractor_offer : review?.payer_offer) ?? null;
  const mySeal = (side === "client" ? review?.payer_sealed : review?.contractor_sealed) ?? null;
  const theirSeal = (side === "client" ? review?.contractor_sealed : review?.payer_sealed) ?? null;
  const kept = ownSeal(id, index, side);
  const { opening, opened, error } = useSealOpening(id, index, side, review, onReload);
  const [secret, setSecret] = useState(true);
  /** The seal the visitor wants to replace; a newer one closes the form again. */
  const [changing, setChanging] = useState<string | null>(null);
  const [bps, setBps] = useState(mine ?? theirs ?? 5000);
  const other = side === "client" ? "studio" : "client";
  const amount = useAmount();
  const money = (v: bigint) => `${amount(v, 2)} ${symbol}`;
  const parts = splitParts(share, bps);
  const asked = theirs === null ? null : splitParts(share, theirs);
  const form = !mySeal || changing === mySeal;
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
      {mySeal ? (
        <div className="rounded-lg border border-line bg-white p-3" data-testid="split-sealed">
          <p className="text-[13px]">
            <strong>Your sealed offer is on the ledger.</strong> {kept?.seal === mySeal ? <>It says: {own(splitParts(share, kept.studioBps))}. </> : "The number is in the browser you sealed it with. "}
            {opening ? "Opening it now." : opened ? `It is handed in. One transaction opens both as soon as the ${other}'s number is here too.` : theirSeal ? `The ${other} has sealed one too.` : `The ${other} sees only that you made one.`}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {!form && (
              <Button variant="secondary" onClick={() => setChanging(mySeal)} disabled={busy !== null || opening} testId="seal-change">
                Change it
              </Button>
            )}
            <Button variant="ghost" onClick={() => onSeal(null)} busy={busy === "drop-seal"} disabled={busy !== null || opening} testId="seal-withdraw">
              Take it back
            </Button>
          </div>
        </div>
      ) : (
        theirSeal && (
          <p className="rounded-lg border border-cobalt/25 bg-white p-3 text-[13px]" data-testid="split-their-seal">
            The {other} sealed an offer. Seal yours, then one transaction opens both. If they overlap, the middle is paid at once.
          </p>
        )
      )}
      <ErrorNote error={error} />
      {form && (
        <>
      <label className="block text-[13px]">
        <span className="text-ink-soft">
          {side === "client" ? (secret ? "The most you would pay?" : "What is the work worth to you?") : secret ? "The least you would take?" : "What would you accept?"} The studio gets <strong className="num text-ink">{pct(bps)}</strong>:
        </span>
        <input type="range" min={0} max={10_000} step={500} value={bps} onChange={(e) => setBps(Number(e.target.value))} className="mt-2 block w-full accent-cobalt" aria-label="The studio's part in percent" aria-valuetext={own(parts)} data-testid="split-range" />
        <span className="num mt-1 block font-semibold" data-testid="split-parts">
          {own(parts)}
        </span>
      </label>
      <div className="flex flex-wrap gap-2">
        {secret ? (
          <Button variant={asked ? "secondary" : "cobalt"} onClick={() => onSeal(bps)} busy={busy === "seal-split"} disabled={busy !== null || opening} testId="split-seal">
            {mySeal ? "Seal a new number" : "Seal my number"}
          </Button>
        ) : (
          <Button variant="secondary" onClick={() => onOffer(bps)} busy={busy === "offer-split"} disabled={busy !== null || bps === mine} testId="split-offer">
            {mine === null ? "Offer this split" : bps === mine ? "This is your offer" : "Change my offer"}
          </Button>
        )}
        {mine !== null && (
          <Button variant="ghost" onClick={() => onOffer(null)} busy={busy === "drop-split"} disabled={busy !== null} testId="split-withdraw">
            Take my offer back
          </Button>
        )}
      </div>
      <label className="flex items-center gap-2 text-[13px]">
        <input type="checkbox" checked={secret} onChange={(e) => setSecret(e.target.checked)} className="accent-cobalt" data-testid="split-secret" />
        Keep my number hidden until the {other} has fixed one too
      </label>
      <p className="text-[12px] text-ink-faint" aria-live="polite" data-testid="split-note">
        {secret && mine === null
          ? `The ${other} learns your number only after fixing one of its own. If you would pay at least what the studio would take, the contract pays the middle at once. If not, both numbers stay as open offers. This service hands both in together and cannot change either.`
          : mine === null
          ? `When you and the ${other} name the same split, the contract pays both sides in the same moment. An offer costs nothing and can be taken back.`
          : waiting
            ? `The ${other} has your offer and is answering.`
            : theirs === null
              ? `Your offer is on the ledger. If the ${other} accepts it, the money moves at once.`
              : `You offered ${pct(mine)}, the ${other} asks for ${pct(theirs)}. Nothing moves until both numbers are the same.`}
      </p>
        </>
      )}
    </div>
  );
}
