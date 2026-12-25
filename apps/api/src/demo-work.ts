import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PARCEL_PIECE_BYTES, hexToBytes, makeParcel, sha256HexOf, type CutSamples, type Parcel, type PictureGrid } from "@paidmark/sdk";
import { REPO_ROOT } from "./env.js";

/**
 * What the demo studio delivers: a brand sheet, first version and final
 * artwork. Every invoice gets its own sealed copy with its own key. The key
 * follows from the studio's secret, so nothing has to be stored and every
 * server of this deployment opens the same delivery.
 */
const DIR = join(REPO_ROOT, "apps", "api", "assets", "demo-work");
/** The demo's client link holds no secret: anyone may look at a demo invoice. */
export const DEMO_LINK_SECRET = "open-demo-delivery-for-everyone";
const KEEP = 40;

/**
 * `first` is the first version, `final` the finished artwork. `spoiled` is the
 * finished artwork from a studio that cheats: it keeps its key to itself, so
 * no server can check the file, and one piece opens to rubbish.
 */
export type DemoKind = "first" | "final" | "spoiled";
/** The reference of an invoice whose client is meant to be cheated. */
export const SPOILED_REFERENCE = "Brand sheet from a dishonest studio";
/** A piece in the middle of the picture itself. */
const SPOILED_AT = 0.7;

type Work = { file: Uint8Array; preview: Uint8Array; samples: CutSamples };

export class DemoWork {
  private readonly art = new Map<number, Promise<Work>>();
  private readonly parcels = new Map<string, Promise<Parcel>>();

  constructor(
    private readonly secret: Uint8Array,
    private readonly escrow: string,
  ) {}

  keyHex(id: number, idx: number): string {
    return createHmac("sha256", this.secret).update(`paidmark-demo-work-v1:${this.escrow}:${id}/${idx}`).digest("hex");
  }

  keyHash(id: number, idx: number): Promise<string> {
    return sha256HexOf(hexToBytes(this.keyHex(id, idx)));
  }

  private work(n: 0 | 1): Promise<Work> {
    let w = this.art.get(n);
    if (!w) {
      w = (async () => {
        const [file, text] = await Promise.all([readFile(join(DIR, `work-${n}.png`)), readFile(join(DIR, `work-${n}.json`), "utf8")]);
        const { squares, preview, type, ...grid } = JSON.parse(text) as PictureGrid & { type: string; preview: string; squares: string[] };
        const bytes = (b64: string) => new Uint8Array(Buffer.from(b64, "base64"));
        return { file: new Uint8Array(file), preview: bytes(preview), samples: { grid, type, labels: squares.map(() => ""), parts: squares.map(bytes) } };
      })();
      this.art.set(n, w);
    }
    return w;
  }

  /** What may have been delivered for milestone `idx`. An invoice with one milestone gets the final artwork at once. */
  kinds(idx: number): DemoKind[] {
    return idx === 0 ? ["first", "final", "spoiled"] : ["final"];
  }

  parcel(id: number, idx: number, kind: DemoKind): Promise<Parcel> {
    const at = `${id}/${idx}/${kind}`;
    let p = this.parcels.get(at);
    if (!p) {
      p = this.work(kind === "first" ? 0 : 1).then(({ file, preview, samples }) => {
        const pieces = samples.parts.reduce((n, s) => n + Math.ceil(s.length / PARCEL_PIECE_BYTES), 0);
        return makeParcel({
          escrow: this.escrow,
          invoice: id,
          milestone: idx,
          name: kind === "first" ? "north-quay-first-version.png" : "north-quay-final-artwork.png",
          type: "image/png",
          file,
          preview: { bytes: preview, type: "image/webp" },
          samples,
          linkSecret: DEMO_LINK_SECRET,
          keyHex: this.keyHex(id, idx),
          ...(kind === "spoiled" ? { keyAt: "studio" as const, spoil: pieces + Math.floor((file.length / PARCEL_PIECE_BYTES) * SPOILED_AT) } : {}),
        });
      });
      this.parcels.set(at, p);
      if (this.parcels.size > KEEP) this.parcels.delete(this.parcels.keys().next().value!);
    }
    return p;
  }
}
