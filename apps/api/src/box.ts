import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/** Shuts small secrets before they go to a store that others may read: AES-256-GCM with a key derived for one `use`. */
export class Box {
  private readonly key: Buffer;

  constructor(secret: Uint8Array, use: string) {
    this.key = Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), use, 32));
  }

  shut(open: Uint8Array): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    return Buffer.concat([iv, c.update(open), c.final(), c.getAuthTag()]).toString("base64");
  }

  /** Throws when it was shut with another secret or changed since. */
  open(shut: string): Buffer {
    const b = Buffer.from(shut, "base64");
    const d = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(-16));
    return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]);
  }
}
