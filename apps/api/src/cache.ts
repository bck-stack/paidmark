/**
 * In-memory stale-while-revalidate cache for one expensive read (the live
 * `GET /api/state` snapshot reads every invoice from Soroban RPC).
 *
 * - `HIT`: the stored value is younger than `ttlMs` and is returned as is.
 * - `STALE`: the stored value is older than `ttlMs` but younger than
 *   `maxStaleMs`; it is returned at once and one background refresh starts.
 * - `MISS`: nothing usable is stored (cold start, `fresh`, invalidated or too
 *   old); the caller waits for a load.
 *
 * Concurrent loads are deduplicated: every caller that needs a refresh while
 * one is in flight shares that promise. `invalidate()` drops the stored value
 * and detaches any in-flight load, so a read that started before a mutation
 * can never be stored after it.
 */
export type CacheStatus = "HIT" | "STALE" | "MISS";

export interface CacheResult<T> {
  value: T;
  status: CacheStatus;
  /** Milliseconds since the returned value was loaded. */
  ageMs: number;
}

export interface SwrCacheOptions {
  ttlMs?: number;
  /** Values older than this are never served; the request waits for a load instead. */
  maxStaleMs?: number;
  now?: () => number;
  onBackgroundError?: (e: unknown) => void;
}

export const STATE_CACHE_TTL_MS = 15_000;
/** What changes an invoice also drops the stored value, so an old one differs only in prices and the ledger number. */
export const STATE_CACHE_MAX_STALE_MS = 60 * 60_000;

export class SwrCache<T> {
  private readonly ttlMs: number;
  private readonly maxStaleMs: number;
  private readonly now: () => number;
  private readonly onBackgroundError: (e: unknown) => void;
  private entry: { value: T; at: number } | null = null;
  private inflight: Promise<{ value: T; at: number }> | null = null;
  private generation = 0;
  /** Number of loads started (for tests and diagnostics). */
  loads = 0;

  constructor(
    private readonly load: () => Promise<T>,
    opts: SwrCacheOptions = {},
  ) {
    this.ttlMs = opts.ttlMs ?? STATE_CACHE_TTL_MS;
    this.maxStaleMs = Math.max(opts.maxStaleMs ?? STATE_CACHE_MAX_STALE_MS, this.ttlMs);
    this.now = opts.now ?? Date.now;
    this.onBackgroundError = opts.onBackgroundError ?? (() => undefined);
  }

  async get(opts: { fresh?: boolean } = {}): Promise<CacheResult<T>> {
    const e = this.entry;
    if (!opts.fresh && e) {
      const age = this.now() - e.at;
      if (age < this.ttlMs) return { value: e.value, status: "HIT", ageMs: age };
      if (age < this.maxStaleMs) {
        this.refresh().catch(this.onBackgroundError);
        return { value: e.value, status: "STALE", ageMs: age };
      }
    }
    const loaded = await this.refresh();
    return { value: loaded.value, status: "MISS", ageMs: Math.max(0, this.now() - loaded.at) };
  }

  /** Starts (or joins) a load and stores its result unless the cache was invalidated meanwhile. */
  private refresh(): Promise<{ value: T; at: number }> {
    if (this.inflight) return this.inflight;
    const gen = this.generation;
    this.loads++;
    const p = this.load().then(
      (value) => {
        const entry = { value, at: this.now() };
        if (gen === this.generation) this.entry = entry;
        return entry;
      },
    );
    this.inflight = p;
    const clear = () => {
      if (this.inflight === p) this.inflight = null;
    };
    p.then(clear, clear);
    return p;
  }

  /** Loads once ahead of the first request. Never rejects. */
  async warm(): Promise<boolean> {
    try {
      await this.refresh();
      return true;
    } catch (e) {
      this.onBackgroundError(e);
      return false;
    }
  }

  invalidate(): void {
    this.generation++;
    this.entry = null;
    this.inflight = null;
  }

  peek(): T | null {
    return this.entry?.value ?? null;
  }
}
