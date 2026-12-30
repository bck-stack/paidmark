import { offerSeal } from "@paidmark/sdk";
import { Box } from "./box.js";
import type { DeliveryStore } from "./delivery.js";
import { HttpError, type MilestoneReviewJson } from "./types.js";

/**
 * Numbers of two people who look for a split, each sealed on the ledger first.
 *
 * Each side hands its number and salt to this desk once both seals are on the
 * ledger; an earlier number is refused, so this server does not know one while
 * the other can still be chosen. When the desk has both, one transaction opens
 * them together, so nobody sees the other number and then walks away.
 */
export type OfferSide = "client" | "studio";
export interface Opening {
  studioBps: number;
  salt: string;
}

export class OfferDesk {
  private readonly openings = new Map<string, Opening>();
  private readonly box: Box;

  constructor(
    private readonly store: DeliveryStore,
    secret: Uint8Array,
  ) {
    this.box = new Box(secret, "paidmark-sealed-offers-v1");
  }

  async load(): Promise<void> {
    for (const { key, value } of await this.store.list("offer:")) {
      if (typeof value === "string") this.openings.set(key.slice("offer:".length), JSON.parse(this.box.open(value).toString("utf8")) as Opening);
    }
  }

  /** Takes one side's opening of the seal that is on the ledger. */
  async take(id: number, idx: number, side: OfferSide, opening: Opening, review: MilestoneReviewJson | undefined): Promise<void> {
    const seal = side === "client" ? review?.payer_sealed : review?.contractor_sealed;
    if (!seal || seal !== (await offerSeal({ invoice: id, milestone: idx, side, studioBps: opening.studioBps, saltHex: opening.salt }))) {
      throw new HttpError(409, "this is not the offer that is sealed on the ledger", "SealedOfferMismatch");
    }
    if (!review?.payer_sealed || !review.contractor_sealed) throw new HttpError(409, "keep your number until the other side has sealed one too", "OtherOfferNotSealed");
    const key = `${id}/${idx}/${side}`;
    this.openings.set(key, opening);
    await this.store.put(`offer:${key}`, this.box.shut(Buffer.from(JSON.stringify(opening))));
  }

  /** Both openings, when both are here and fit the seals on the ledger. */
  async both(id: number, idx: number, review: MilestoneReviewJson): Promise<{ client: Opening; studio: Opening } | null> {
    const fits = async (side: OfferSide, seal: string | null) => {
      const o = this.openings.get(`${id}/${idx}/${side}`);
      return o && seal && (await offerSeal({ invoice: id, milestone: idx, side, studioBps: o.studioBps, saltHex: o.salt })) === seal ? o : null;
    };
    const [client, studio] = await Promise.all([fits("client", review.payer_sealed), fits("studio", review.contractor_sealed)]);
    return client && studio ? { client, studio } : null;
  }

  async forget(id: number, idx: number): Promise<void> {
    for (const side of ["client", "studio"]) {
      const key = `${id}/${idx}/${side}`;
      if (this.openings.delete(key)) await this.store.put(`offer:${key}`, null);
    }
  }
}
