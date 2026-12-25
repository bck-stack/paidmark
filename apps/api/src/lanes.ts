import type { Keypair } from "@paidmark/sdk";

type Job<T> = (source: Keypair) => Promise<T>;

/**
 * A Stellar account sends one transaction after the other, because each one carries the next sequence
 * number. With a single sending account two visitors who pay at the same moment would wait for each
 * other. The lanes are extra accounts that only carry transactions: they sign nothing the contracts ask
 * for, and the sponsor pays their fees, so any of them can take the next job.
 *
 * Jobs with the same key keep their order, so two steps of one invoice never overtake each other.
 */
export class Lanes {
  private readonly free: Keypair[] = [];
  private readonly waiting: ((lane: Keypair) => void)[] = [];
  private readonly last = new Map<string, Promise<unknown>>();
  private open = 0;

  /** `single` runs a job while no lane is open yet. */
  constructor(private readonly single: <T>(job: Job<T>) => Promise<T>) {}

  get size(): number {
    return this.open;
  }

  add(lane: Keypair): void {
    this.open++;
    this.release(lane);
  }

  run<T>(key: string, job: Job<T>): Promise<T> {
    const next = () => this.take(job);
    const result = (this.last.get(key) ?? Promise.resolve()).then(next, next);
    const done = result.then(
      () => undefined,
      () => undefined,
    );
    this.last.set(key, done);
    void done.then(() => {
      if (this.last.get(key) === done) this.last.delete(key);
    });
    return result;
  }

  private async take<T>(job: Job<T>): Promise<T> {
    if (this.open === 0) return this.single(job);
    const lane = this.free.shift() ?? (await new Promise<Keypair>((r) => this.waiting.push(r)));
    try {
      return await job(lane);
    } finally {
      this.release(lane);
    }
  }

  private release(lane: Keypair): void {
    const next = this.waiting.shift();
    if (next) next(lane);
    else this.free.push(lane);
  }
}
