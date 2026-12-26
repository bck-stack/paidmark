/**
 * Deterministic ZIP archive reassembly for `v: 3` self-contained archive
 * deliveries.
 *
 * Each sample part is one inner file of the archive (exact raw bytes), labeled
 * with its archive path. After payment, `assembleZip` rebuilds the `.zip`
 * deterministically using a fixed timestamp so every inner file is restored
 * byte for byte while the outer ZIP wrapper bytes are reproducible on both
 * studio and client devices.
 */
import { zipSync, type Zippable } from "fflate";

const FIXED_MTIME = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));

/** Validates that a ZIP entry label is a safe relative path without traversal. */
export function isSafeZipEntryPath(name: string): boolean {
  if (!name || name.length > 80) return false;
  if (name.startsWith("/") || name.endsWith("/") || name.includes("\\") || name.includes("\0")) return false;
  return !name.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
}

/**
 * Rebuilds a ZIP archive deterministically from its inner entry paths and raw
 * file bytes. Every unpacked file is byte-for-byte identical to `parts[i]`.
 */
export function assembleZip(labels: readonly string[], parts: readonly Uint8Array[]): Uint8Array {
  if (labels.length === 0 || labels.length !== parts.length) {
    throw new Error("ZIP delivery entries do not match");
  }
  const seen = new Set<string>();
  const entries: Zippable = {};
  for (let i = 0; i < labels.length; i++) {
    const name = labels[i]!;
    if (!isSafeZipEntryPath(name) || seen.has(name)) {
      throw new Error(`invalid or duplicate ZIP entry path: ${name}`);
    }
    seen.add(name);
    entries[name] = [parts[i]!, { mtime: FIXED_MTIME, level: 6 }];
  }
  return zipSync(entries);
}
