/** At most `max` times within any `windowMs`. */
export class RateLimit {
  private times: number[] = [];
  constructor(private readonly max: number, private readonly windowMs: number, private readonly now: () => number = Date.now) {}

  allow(): boolean {
    const t = this.now();
    this.times = this.times.filter((x) => x <= t && t - x < this.windowMs);
    if (this.times.length >= this.max) return false;
    this.times.push(t);
    return true;
  }

  reset(): void { this.times = []; }
}

/** The page's own errors for daemon.log: what it throws, rejects or prints
 *  with console.error was only ever in the developer tools. A page that
 *  fails on every frame must not fill the log. */
export function createPageErrorLog(write: (line: string) => void, now: () => number = Date.now): (level: string, message: string, source: string, line: number) => void {
  const limit = new RateLimit(20, 60_000, now);
  let dropped = 0;
  return (level, message, source, line) => {
    if (level !== 'error') return;
    if (!limit.allow()) { dropped++; return; }
    if (dropped > 0) { write(`[page] (${dropped} more errors not shown)`); dropped = 0; }
    const file = source.split(/[\\/]/).pop() ?? '';
    write(`[page] ${message.slice(0, 2000)}${file ? ` (${file}:${line})` : ''}`);
  };
}
