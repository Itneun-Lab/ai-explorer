/** Which live tabs cannot write their log now (full disk, a drive that
 *  dropped out), as one state for the window's banner. */
export class LogHealth {
  private readonly failing = new Map<string, string>();
  private reported: string | null = null;

  /** `onChange` gets the error code of a failing tab, or null when every
   *  live tab saves again. */
  constructor(private readonly onChange: (reason: string | null) => void = () => {}) {}

  result(sid: string, error: Error | null): void {
    if (!error) {
      if (!this.failing.has(sid)) return;
      // The disk works again. A quiet tab would keep the banner up until its
      // next output; one that still cannot save says so at its next write.
      this.failing.clear();
      console.error(`[SessionManager] sid=${sid} log writes work again; what came in between is missing from its log`);
    } else {
      if (this.failing.has(sid)) return;
      this.failing.set(sid, (error as NodeJS.ErrnoException).code ?? 'error');
      console.error(`[SessionManager] sid=${sid} log write failed; the tab keeps running without saving its log: ${error.message}`);
    }
    this.report();
  }

  /** The tab ended. */
  forget(sid: string): void {
    if (this.failing.delete(sid)) this.report();
  }

  clear(): void {
    this.failing.clear();
    this.report();
  }

  private report(): void {
    const reason = this.failing.values().next().value ?? null;
    if (reason === this.reported) return;
    this.reported = reason;
    this.onChange(reason);
  }
}
