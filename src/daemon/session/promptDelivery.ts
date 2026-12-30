import type { Clock } from '../types/session.js';
import {
  ENTER_MAX_WAIT_MS, ENTER_MIN_GAP_MS, ENTER_QUIET_MS, READY_MIN_AGE_MS, READY_QUIET_MS,
} from '../schedule/constants.js';
import type { ComposerInput } from './composerInput.js';
import { UNKNOWN } from './inputDraft.js';
import type { CliState, LiveTab } from './liveTab.js';
import type { PtyManager } from './PtyManager.js';
import type { TabEvents } from './tabEvents.js';
import type { WorkStateTracker } from './workState.js';

/** deliverPrompt's outcome; only 'sent' pressed Enter. 'busy': the CLI
 *  started work or asked something while the paste settled (an Enter then
 *  could answer its prompt); 'cancelled': the caller no longer wanted it. */
export type DeliverResult = 'sent' | 'no-pty' | 'interrupted' | 'cli-gone' | 'slow-echo' | 'busy' | 'cancelled';

/** The parts of a tab a delivery reads and writes. */
export type DeliveryTab = Pick<LiveTab, 'ptyId' | 'log' | 'inputGen' | 'lastOutputAt' | 'startedAt' | 'pasteMode' | 'waits'>;

/** What PromptDelivery needs of the SessionManager. */
export interface PromptDeliveryHost {
  now: Clock;
  /** The tab if its PTY runs. */
  live(id: string): DeliveryTab | undefined;
  events: Pick<TabEvents, 'record' | 'emit'>;
  pty: Pick<PtyManager, 'write'>;
  work: Pick<WorkStateTracker, 'get' | 'titleState'>;
  composer: Pick<ComposerInput, 'setDraft' | 'markTyped'>;
  cliState(id: string): CliState | null;
}

/**
 * Typing a scheduled prompt into a tab: paste it, wait until the CLI has taken
 * it in, press Enter only when that is safe; and telling when a tab can take a
 * prompt at all (readyForInput).
 */
export class PromptDelivery {
  constructor(private readonly host: PromptDeliveryHost) {}

  /**
   * A tab schedule types `paste` (promptInput.pasteBytes) into tab `id`, waits
   * until the CLI has taken it in (output quiet ENTER_QUIET_MS, at least
   * ENTER_MIN_GAP_MS, at most ENTER_MAX_WAIT_MS — codex needed 6.4 s for 8,000
   * characters), then presses Enter — only if the same PTY is there, the user
   * typed nothing meanwhile, the CLI is still up and resting (no work or
   * question started meanwhile: an Enter could answer a permission prompt)
   * and `stillWanted` agrees. Otherwise no Enter: the paste is likely left in
   * the composer, which the caller reports — and which counts as a draft
   * until the user sends or clears it, so the next run doesn't paste on top
   * and submit both. The user's last-key time doesn't count this input.
   */
  async deliverPrompt(id: string, paste: string, stillWanted: () => boolean = () => true): Promise<DeliverResult> {
    const { host } = this;
    const tab = host.live(id);
    const log = tab?.log;
    if (!tab || !log) return 'no-pty';
    const gen0 = tab.inputGen;
    const wroteAt = host.now();
    host.events.emit(id, host.events.record(id, log, { ts: wroteAt, kind: 'input', payload: { data: paste } }));
    host.pty.write(tab.ptyId, paste);
    host.composer.setDraft(id, UNKNOWN);
    /** No Enter, the paste left in the composer (work starting meanwhile
     *  cleared the draft mark, but the paste is still there). */
    const left = (r: DeliverResult): DeliverResult => {
      if (host.live(id) === tab && tab.inputGen === gen0) host.composer.setDraft(id, UNKNOWN);
      return r;
    };
    if (!(await this.wait(tab, ENTER_MIN_GAP_MS))) return 'no-pty';
    for (;;) {
      if (host.live(id) !== tab) return 'no-pty';
      const now = host.now();
      const quiet = now - Math.max(tab.lastOutputAt ?? 0, wroteAt);
      if (quiet >= ENTER_QUIET_MS) break;
      if (now - wroteAt >= ENTER_MAX_WAIT_MS) return left('slow-echo');
      if (!(await this.wait(tab, ENTER_QUIET_MS - quiet))) return 'no-pty';
    }
    if (host.live(id) !== tab) return 'no-pty';
    if (tab.inputGen !== gen0) return 'interrupted';
    if (host.cliState(id) !== 'up') return 'cli-gone';
    const w = host.work.get(id)?.state;
    if (w === 'working' || w === 'input' || host.work.titleState(id)?.resting !== true) return left('busy');
    if (!stillWanted()) return left('cancelled');
    const enterLog = tab.log;
    if (enterLog) host.events.emit(id, host.events.record(id, enterLog, { ts: host.now(), kind: 'input', payload: { data: '\r' } }));
    host.pty.write(tab.ptyId, '\r');
    host.composer.setDraft(id, 0);
    // For 유휴 탭 자동 종료 only (not the user's last key): the prompt is in, but the
    // title may still say done until the CLI shows it working.
    host.composer.markTyped(id);
    return 'sent';
  }

  /** Resolves true after `ms`, or false at once if the tab ends first
   *  (TabTeardown cancels what is in `tab.waits`). */
  private wait(tab: DeliveryTab, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const set = tab.waits ?? (tab.waits = new Set());
      const timer = setTimeout(() => { set.delete(cancel); resolve(true); }, Math.max(0, ms));
      const cancel = (): void => { clearTimeout(timer); set.delete(cancel); resolve(false); };
      set.add(cancel);
    });
  }

  /** The CLI rests and can take a prompt: its resting title, started a while
   *  ago, output quiet, and bracketed paste on (both CLIs turn it on at start
   *  and off at exit, measured 2026-12-07 — so a program that set its own
   *  title after codex exited is not taken for codex resting). Start-up's
   *  'idle' work state is not a ready signal. */
  readyForInput(id: string, now: number): boolean {
    const { host } = this;
    const tab = host.live(id);
    const started = tab?.startedAt;
    if (!tab || started === undefined) return false;
    if (host.cliState(id) !== 'up' || host.work.titleState(id)?.resting !== true) return false;
    if (now - started < READY_MIN_AGE_MS) return false;
    if (now - (tab.lastOutputAt ?? started) < READY_QUIET_MS) return false;
    return tab.pasteMode === true;
  }
}
