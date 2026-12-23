/** Retry delays of the live connections: 3 s, then doubling up to 60 s. */
export const RETRY_FIRST_MS = 3_000;
export const RETRY_MAX_MS = 60_000;

export class Backoff {
  private tries = 0;

  constructor(private readonly firstMs = RETRY_FIRST_MS, private readonly maxMs = RETRY_MAX_MS) {}

  /** The wait before the next retry; each call makes the one after it longer. */
  next(): number {
    const d = Math.min(this.maxMs, this.firstMs * 2 ** this.tries);
    if (d < this.maxMs) this.tries++;
    return d;
  }

  /** Real data arrived: the next outage starts from the first wait again. */
  reset(): void {
    this.tries = 0;
  }
}
