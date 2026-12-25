/** Sealed offers this browser made. Without the salt kept here nobody can open them, this page included. */
import { useEffect, useRef, useState } from "react";
import { newOfferSalt, offerSeal } from "@paidmark/sdk/browser";
import { api, type MilestoneReview, type SplitSide } from "./api";

const KEY = "paidmark.sealedOffers";
const LOOK_AGAIN_MS = 6_000;

export interface OwnSeal {
  seal: string;
  studioBps: number;
  salt: string;
  /** The pair of seals this offer was opened against. */
  opened?: string;
}

const at = (id: number, index: number, side: SplitSide) => `${id}/${index}/${side}`;

function all(): Record<string, OwnSeal> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, OwnSeal>;
  } catch {
    return {};
  }
}

export const ownSeal = (id: number, index: number, side: SplitSide): OwnSeal | null => all()[at(id, index, side)] ?? null;

/** Makes a seal and keeps its salt before anything is signed. Throws when this browser refuses to store it. */
export async function makeSeal(id: number, index: number, side: SplitSide, studioBps: number): Promise<OwnSeal> {
  const salt = newOfferSalt();
  const made = { seal: await offerSeal({ invoice: id, milestone: index, side, studioBps, saltHex: salt }), studioBps, salt };
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...all(), [at(id, index, side)]: made }));
  } catch {
    throw new Error("This browser keeps no data for the page, so a sealed offer could not be opened later. Use an open offer instead.");
  }
  return made;
}

function markOpened(id: number, index: number, side: SplitSide, round: string): void {
  const own = ownSeal(id, index, side);
  if (!own) return;
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...all(), [at(id, index, side)]: { ...own, opened: round } }));
  } catch {
    // Only the next visit of the page would ask once more.
  }
}

/** Opens this side's offer as soon as the other side has sealed one. */
export function useSealOpening(id: number, index: number, side: SplitSide, review: MilestoneReview | null, onChanged: () => void): { opening: boolean; opened: boolean; error: string | null } {
  const mine = side === "client" ? review?.payer_sealed : review?.contractor_sealed;
  const theirs = side === "client" ? review?.contractor_sealed : review?.payer_sealed;
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tried = useRef("");
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const round = mine && theirs && !review?.released ? `${mine}:${theirs}` : null;

  useEffect(() => {
    const own = ownSeal(id, index, side);
    if (!round || !own || own.seal !== mine || own.opened === round || tried.current === round) return;
    tried.current = round;
    setOpening(true);
    setError(null);
    api
      .openOffer(id, index, { side, studioBps: own.studioBps, salt: own.salt })
      .then(() => markOpened(id, index, side, round))
      .catch((e: Error) => setError(e.message))
      .finally(() => {
        setOpening(false);
        changed.current();
      });
  }, [round, mine, id, index, side]);

  // The other side opens in its own time, on another device.
  const waiting = !!mine && !review?.released;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => !document.hidden && changed.current(), LOOK_AGAIN_MS);
    return () => clearInterval(t);
  }, [waiting]);

  return { opening, opened: !!round && ownSeal(id, index, side)?.opened === round, error };
}
