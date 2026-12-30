import type { MetadataStore } from '../store/MetadataStore.js';
import type { Clock } from '../types/session.js';
import type { CliState, LiveTab } from './liveTab.js';
import { CONVERSATION_ID } from './shellResolver.js';
import { isCodexHelperTurn, type CliSignal, type SignalHub } from './signalHub.js';
import type { WorkStateTracker } from './workState.js';

/** The parts of a tab the signals read and write. */
export type SignalTab = Pick<LiveTab, 'id' | 'tool' | 'signalConv' | 'agyContext' | 'pasteMode'>;

/** What SignalIntake needs of the SessionManager. */
export interface SignalIntakeHost {
  store: Pick<MetadataStore, 'getSession' | 'setCliSessionId'>;
  now: Clock;
  work: Pick<WorkStateTracker, 'isTracked' | 'track' | 'signal' | 'isSignalled' | 'clearSignalled'>;
  signalHub: Pick<SignalHub, 'onSignal' | 'forget'> | undefined;
  /** What a new tab of `tool` gets in its environment (AIE_SIGNAL_PIPE,
   *  AIE_SIGNAL_CHAIN), or null when the setting is off for it. */
  signalEnv: ((tool: string) => Record<string, string> | null) | undefined;
  /** The tab if its PTY runs; held: also while it is ending. */
  live(id: string): SignalTab | undefined;
  held(id: string): SignalTab | undefined;
  cliState(id: string): CliState | null;
  emitMutation(): void;
}

/**
 * What the CLIs report about themselves (signalHub.ts), taken into the daemon:
 * the conversation id goes to the row, agy's context size to its tab, the
 * rest to the work state; then whoever listens is told.
 */
export class SignalIntake {
  private readonly listeners = new Set<(sig: CliSignal) => void>();

  constructor(private readonly host: SignalIntakeHost) {
    host.signalHub?.onSignal((sig) => this.onSignal(sig));
  }

  /** Every signal taken in, after the work state and conversation id have
   *  been updated from it. */
  onReceived(cb: (sig: CliSignal) => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  /** agy tabs: the context window as its last signal said, or null. */
  agyContext(id: string): { used: number; window: number; at: number } | null {
    return this.host.held(id)?.agyContext ?? null;
  }

  /** What a new tab of `tool` gets in its environment, or null. A setup that
   *  throws never stops the tab from starting. */
  envFor(tool: string): Record<string, string> | null {
    try {
      return this.host.signalEnv?.(tool) ?? null;
    } catch (err) {
      console.error('[SessionManager] CLI signals skipped:', (err as Error).message);
      return null;
    }
  }

  private onSignal(sig: CliSignal): void {
    const { work } = this.host;
    const id = sig.tab;
    const tab = this.host.live(id);
    if (!tab) return;
    // codex's own title-making turn is neither the tab's turn nor its conversation.
    if (sig.cli === 'codex' && isCodexHelperTurn(sig.data)) return;
    // agy has no title, so it is watched from its first signal on.
    if (sig.cli === 'agy' && !work.isTracked(id)) work.track(id, 'agy');
    // The conversation first: whoever hears the work state change may read it.
    this.noteConversation(tab, sig);
    if (sig.cli === 'agy') this.noteAgyContext(tab, sig);
    work.signal(id, sig);
    for (const cb of this.listeners) {
      try { cb(sig); } catch (err) { console.error('[SessionManager] signal listener threw:', err); }
    }
  }

  /** The conversation id a signal carries goes to the row (유휴 탭 자동 종료 reopens on
   *  it): claude `SessionStart.session_id` (a new one after /clear), codex
   *  `notify.thread-id`, agy `conversation_id` (empty until the first prompt:
   *  never clears an id). */
  private noteConversation(tab: SignalTab, sig: CliSignal): void {
    const id = tab.id;
    const d = typeof sig.data === 'object' && sig.data !== null ? sig.data : null;
    if (!d) return;
    const raw = sig.cli === 'claude' ? (sig.ev === 'SessionStart' ? d['session_id'] : undefined)
      : sig.cli === 'codex' ? (sig.ev === 'notify' ? (d['thread-id'] ?? d['thread_id']) : undefined)
        : d['conversation_id'];
    if (typeof raw !== 'string' || !CONVERSATION_ID.test(raw)) return;
    const conv = raw.toLowerCase();
    try {
      let known = tab.signalConv;
      if (known === undefined) {
        known = (this.host.store.getSession(id)?.cliSessionId ?? '').toLowerCase();
        tab.signalConv = known;
      }
      if (known === conv) return;
      tab.signalConv = conv;
      this.host.store.setCliSessionId(id, conv);
      this.host.emitMutation();
    } catch (err) {
      console.error(`[SessionManager] sid=${id} conversation id from signal not saved:`, (err as Error).message);
    }
  }

  private noteAgyContext(tab: SignalTab, sig: CliSignal): void {
    const d = typeof sig.data === 'object' && sig.data !== null ? sig.data : null;
    const cw = d?.['context_window'];
    if (typeof cw !== 'object' || cw === null) return;
    const c = cw as Record<string, unknown>;
    const size = Number(c['context_window_size']);
    const pct = Number(c['used_percentage']);
    // A size of 0 is start-up, before the model is known.
    if (!Number.isFinite(size) || size <= 0 || !Number.isFinite(pct) || pct <= 0) return;
    tab.agyContext = { used: Math.round(size * pct / 100), window: size, at: this.host.now() };
  }

  /** The CLI exited back to cmd: its signals are over (a CLI started by hand
   *  in the tab has none), so the tab is judged by its screen again. Asked
   *  after every output chunk of a tab that signals. */
  noteCliGone(tab: SignalTab): void {
    const id = tab.id;
    if (!this.host.work.isSignalled(id)) return;
    // agy sets bracketed paste on at start and off at exit: only an explicit
    // off is an exit (its first signals come before the screen is up).
    if (tab.tool === 'agy' && tab.pasteMode !== false) return;
    if (this.host.cliState(id) !== 'gone') return;
    this.host.work.clearSignalled(id);
    this.host.signalHub?.forget(id);
    tab.signalConv = undefined;
  }
}
