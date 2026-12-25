import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { makeParcel, sha256HexOf, hexToBytes, type Parcel, type SquareGrid } from "@paidmark/sdk";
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

type Work = { file: Uint8Array; preview: Uint8Array; grid: Omit<SquareGrid, "hashes"> & { parts: Uint8Array[] } };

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
        const { squares, preview, ...grid } = JSON.parse(text) as Omit<SquareGrid, "hashes"> & { preview: string; squares: string[] };
        const bytes = (b64: string) => new Uint8Array(Buffer.from(b64, "base64"));
        return { file: new Uint8Array(file), preview: bytes(preview), grid: { ...grid, parts: squares.map(bytes) } };
      })();
      this.art.set(n, w);
    }
    return w;
  }

  /** An invoice with one milestone is delivered with the final artwork at once. */
  parcel(id: number, idx: number, onlyOne = false): Promise<Parcel> {
    const first = idx === 0 && !onlyOne;
    const at = `${id}/${idx}/${first}`;
    let p = this.parcels.get(at);
    if (!p) {
      p = this.work(first ? 0 : 1).then(({ file, preview, grid }) =>
        makeParcel({
          escrow: this.escrow,
          invoice: id,
          milestone: idx,
          name: first ? "north-quay-first-version.png" : "north-quay-final-artwork.png",
          type: "image/png",
          file,
          preview: { bytes: preview, type: "image/webp" },
          squares: grid,
          linkSecret: DEMO_LINK_SECRET,
          keyHex: this.keyHex(id, idx),
        }),
      );
      this.parcels.set(at, p);
      if (this.parcels.size > KEEP) this.parcels.delete(this.parcels.keys().next().value!);
    }
    return p;
  }
}
