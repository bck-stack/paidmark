/**
 * Answers for a studio that keeps the keys of its deliveries in this browser,
 * on any open page of the site: the keys of a sample the client has chosen,
 * and the key of the whole file once the contract itself, read from a public
 * Stellar server, says that the money is set aside.
 */
import { useEffect } from "react";
import { sampleKeys } from "@paidmark/sdk/browser";
import { api } from "./api";
import { keepPending, keptKeys, type Pending } from "./parcelStore";

const LOOK_MS = 10_000;

async function answer(p: Pending): Promise<void> {
  const { escrow, invoice, milestone } = p.slip;
  const { PaidmarkStellar, awardState } = await import("@paidmark/sdk/rescue");
  const state = await awardState(new PaidmarkStellar(), escrow, invoice, milestone, p.hash);
  if (state !== "locked") {
    if (state === "awarded") await api.giveFileKey(invoice, milestone, p.keyHex);
    return keepPending(escrow, invoice, milestone, { ...p, over: true });
  }
  const view = (await api.parcels(invoice)).parcels.find((v) => v.milestone === milestone);
  if (!view || view.locked) return;
  for (const n of view.samples?.waiting ?? []) await api.giveSampleKeys(invoice, milestone, n, sampleKeys(p.slip, p.keyHex, n));
}

export function useKeyKeeper(): void {
  useEffect(() => {
    let busy = false;
    const look = async () => {
      const mine = keptKeys();
      if (busy || !mine.length) return;
      busy = true;
      // One that fails now is asked for again at the next look.
      for (const p of mine) await answer(p).catch(() => undefined);
      busy = false;
    };
    void look();
    const t = setInterval(() => void look(), LOOK_MS);
    return () => clearInterval(t);
  }, []);
}
