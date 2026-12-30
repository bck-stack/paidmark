/**
 * What happens on the client's device after it approved a locked file:
 *
 *   the money is set aside  ->  the key arrives  ->  this device opens every piece
 *     all as promised       ->  it sends its secret, and the studio is paid
 *     one is not            ->  it sends that piece, and the contract gives the money back
 *
 * The secret is made before the approval and only its hash is signed, so
 * nobody else can confirm the file. Without it the studio is paid an hour
 * after the file opened. It lives in this browser until then, so a page that
 * was closed goes on where it stopped.
 */
import { useSyncExternalStore } from "react";
import { base64Encode, bytesToHex, hexToBytes, sha256HexOf, type ParcelSlip } from "@paidmark/sdk/browser";
import { ApiError, api, type MilestoneReview } from "./api";
import { openFile } from "./lockedFile";

const KEY = "paidmark.confirmSecrets";
/** How often the page asks for a key that is not there yet. */
const ASK_MS = 1_500;
const ASK_STUDIO_MS = 6_000;

export const awarded = (r: Pick<MilestoneReview, "awarded_at" | "released"> | null | undefined): boolean => !!r && !r.released && !!r.awarded_at && r.awarded_at !== "0";

/** The studio's part in basis points when the two sides or an arbiter settled on a split, null after a plain approval. */
export const splitAward = (r: Pick<MilestoneReview, "award_bps"> | null | undefined): number | null => (r?.award_bps != null && r.award_bps < 10_000 ? r.award_bps : null);

const at = (id: number, idx: number) => `${id}/${idx}`;

function secrets(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

function keepSecret(key: string, secret: string | null): void {
  const { [key]: _, ...rest } = secrets();
  try {
    localStorage.setItem(KEY, JSON.stringify(secret ? { ...rest, [key]: secret } : rest));
  } catch {
    // The open page still has it. After a reload the hour without a secret decides.
  }
}

const inPage = new Map<string, string>();

/** The server approves for its demo client. When only the studio has the key, this device gets the secret and settles after its check. */
export async function releaseAsDemo(id: number, idx: number): ReturnType<typeof api.releaseDemo> {
  const r = await api.releaseDemo(id, idx);
  if (r.confirmSecret) {
    inPage.set(at(id, idx), r.confirmSecret);
    keepSecret(at(id, idx), r.confirmSecret);
  }
  return r;
}

/** Makes the secret of an approval and gives the hash that the client signs. */
export async function newConfirmation(id: number, idx: number): Promise<string> {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  inPage.set(at(id, idx), bytesToHex(secret));
  keepSecret(at(id, idx), bytesToHex(secret));
  return sha256HexOf(secret);
}

/** The secret behind the hash on the ledger, when it was made in this browser. A split or an arbiter's decision has none. */
async function secretFor(id: number, idx: number, hash: string | null): Promise<string | null> {
  if (!hash) return null;
  for (const secret of [inPage.get(at(id, idx)), secrets()[at(id, idx)]]) {
    if (secret && (await sha256HexOf(hexToBytes(secret))) === hash) return secret;
  }
  return null;
}

export interface Opening {
  step: "key" | "studio" | "checking" | "open" | "broken";
  /** Pieces checked so far, and how many there are. */
  done: number;
  of: number;
  file: Uint8Array | null;
  /** The parts did not fit together, so `file` is a ZIP with all of them. */
  loose: boolean;
  /** Number of the piece that is not as promised. */
  badPiece: number | null;
  /** What this device has sent about the money. */
  money: "nothing" | "sending" | "paid" | "returned";
  txHash: string | null;
  returnedStroops: string | null;
  error: string | null;
}

const START: Opening = { step: "key", done: 0, of: 0, file: null, loose: false, badPiece: null, money: "nothing", txHash: null, returnedStroops: null, error: null };
const openings = new Map<string, Opening>();
const listeners = new Set<() => void>();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function set(key: string, change: Partial<Opening>): void {
  openings.set(key, { ...(openings.get(key) ?? START), ...change });
  for (const l of listeners) l();
}

export interface OpenJob {
  id: number;
  slip: ParcelSlip;
  /** The key as the ledger shows it, or null to ask the server for it. */
  fileKey: string | null;
  /** The payout is still to come, so what this device finds decides about it. */
  undecided: boolean;
  /** `award_confirm` of the ledger. */
  confirm: string | null;
}

/** Fetches the key, opens the file and, for an undecided payout, sends what it found. Runs once for each delivery. */
export function startOpening(job: OpenJob): void {
  const key = at(job.id, job.slip.milestone);
  const known = openings.get(key);
  if (known && !known.error) return;
  void run(key, job);
}

async function theKey(key: string, { id, slip, fileKey }: OpenJob): Promise<string> {
  if (fileKey) return fileKey;
  for (;;) {
    const { keyHex, waitsFor } = await api.parcelKey(id, slip.milestone);
    if (keyHex) return keyHex;
    set(key, { step: waitsFor === "studio" ? "studio" : "key" });
    await wait(waitsFor === "studio" ? ASK_STUDIO_MS : ASK_MS);
  }
}

async function run(key: string, job: OpenJob): Promise<void> {
  const { id, slip } = job;
  const idx = slip.milestone;
  // A second try keeps the file that is open already.
  const before = openings.get(key);
  set(key, before?.file ? { error: null } : { ...START });
  try {
    if (!before?.file) {
      const keyHex = await theKey(key, job);
      set(key, { step: "checking" });
      const opened = await openFile(id, slip, keyHex, (done, of) => set(key, { done, of }));
      if (opened.bad) {
        const { bad } = opened;
        set(key, { step: "broken", badPiece: bad.piece, money: job.undecided ? "sending" : "nothing" });
        if (!job.undecided) return;
        const r = await api.badPiece(id, idx, { piece: bad.piece, sealed: base64Encode(bad.sealed), plainHash: bytesToHex(bad.plainHash), path: bad.path.map(bytesToHex) });
        set(key, { money: "returned", txHash: r.txHash, returnedStroops: r.returnedStroops });
        keepSecret(key, null);
        return;
      }
      set(key, { step: "open", file: opened.file, loose: opened.loose });
    }
    // This device vouches only for a file that it could put together.
    const secret = job.undecided && !openings.get(key)?.loose ? await secretFor(id, idx, job.confirm) : null;
    if (!secret) return;
    set(key, { money: "sending" });
    try {
      set(key, { money: "paid", txHash: (await api.settle(id, idx, secret)).txHash });
    } catch (e) {
      // Another tab of the same browser was faster.
      if (!(e instanceof ApiError) || e.code !== "MilestoneAlreadyReleased") throw e;
      set(key, { money: "paid" });
    }
    keepSecret(key, null);
  } catch (e) {
    set(key, { error: e instanceof Error ? e.message : String(e), money: "nothing" });
  }
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** What this device did with the delivery so far; null before it started. */
export function useOpening(id: number, idx: number): Opening | null {
  return useSyncExternalStore(subscribe, () => openings.get(at(id, idx)) ?? null);
}

/** For tests: forgets every opening of this page. */
export function forgetOpenings(): void {
  openings.clear();
  inPage.clear();
}
