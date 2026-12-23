import type { Terminal } from '@xterm/xterm';
import { flog } from '../diag/focusLog';

export interface ImeGuardConfig {
  /** ms after compositionstart with no compositionend before forced recovery */
  stuckTimeout: number;
  /** ms of grace period after PTY output before declaring desync */
  desyncGracePeriod: number;
}

const DEFAULT_CONFIG: ImeGuardConfig = {
  stuckTimeout: 15000,
  desyncGracePeriod: 500,
};

/**
 * Monitors xterm.js textarea composition lifecycle to recover from Korean IME
 * desync. Ported from the Electron build; primary trigger paths:
 *
 *   1. stuck-timeout — compositionend not fired within stuckTimeout ms,
 *      usually means Chromium's IME pipeline lost the textarea's focus
 *      mid-composition (e.g. another input took focus during 조합).
 *   2. pty-output-desync — PTY emitted output WHILE we are still composing,
 *      which means the CLI has already echoed our (partial!) input and the
 *      textarea state is out of sync with what's on screen.
 *
 * Recovery is intentionally non-destructive: blur + RAF focus the same
 * textarea. That cycles Chromium's internal composition state without
 * disrupting the user's spot in the terminal.
 *
 * Even in proxy mode (where ProxyInput owns most input), this guard stays
 * attached as a safety net for the case where focus drifts back to xterm's
 * textarea and a composition happens there.
 */
export class ImeGuard {
  private isComposing = false;
  private stuckTimer: ReturnType<typeof setTimeout> | null = null;
  private desyncTimer: ReturnType<typeof setTimeout> | null = null;
  private disposables: (() => void)[] = [];

  constructor(
    private term: Terminal,
    private config: ImeGuardConfig = DEFAULT_CONFIG,
  ) {}

  attach(): void {
    const textarea = this.term.textarea;
    if (!textarea) return;

    const onStart = this.handleCompositionStart.bind(this);
    const onEnd = this.handleCompositionEnd.bind(this);

    // capture:true — run before xterm's CompositionHelper so our state mirrors
    // what xterm will do, not what it already did.
    textarea.addEventListener('compositionstart', onStart, true);
    textarea.addEventListener('compositionend', onEnd, true);

    this.disposables.push(
      () => textarea.removeEventListener('compositionstart', onStart, true),
      () => textarea.removeEventListener('compositionend', onEnd, true),
    );
  }

  detach(): void {
    this.clearTimers();
    for (const dispose of this.disposables) dispose();
    this.disposables = [];
  }

  /** Call from the PTY-output write path. Schedules a desync check if we're
   *  still composing — the CLI has echoed something while the user hadn't
   *  committed yet. */
  onPtyOutput(): void {
    if (!this.isComposing) return;
    if (this.desyncTimer) clearTimeout(this.desyncTimer);
    this.desyncTimer = setTimeout(() => {
      if (this.isComposing) this.recover();
    }, this.config.desyncGracePeriod);
  }

  private handleCompositionStart(): void {
    this.isComposing = true;
    this.clearStuckTimer();
    this.stuckTimer = setTimeout(() => {
      if (this.isComposing) this.recover();
    }, this.config.stuckTimeout);
  }

  private handleCompositionEnd(): void {
    this.isComposing = false;
    this.clearTimers();
  }

  private recover(): void {
    flog('ime-recover');
    this.isComposing = false;
    this.clearTimers();
    const textarea = this.term.textarea;
    if (textarea && document.activeElement === textarea) {
      textarea.blur();
      requestAnimationFrame(() => textarea.focus({ preventScroll: true }));
    }
  }

  private clearTimers(): void {
    this.clearStuckTimer();
    if (this.desyncTimer) {
      clearTimeout(this.desyncTimer);
      this.desyncTimer = null;
    }
  }

  private clearStuckTimer(): void {
    if (this.stuckTimer) {
      clearTimeout(this.stuckTimer);
      this.stuckTimer = null;
    }
  }
}
