import { Terminal, type IDisposable } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import type { WsClient } from '../api/wsClient';
import type { ServerWsMsg } from '../api/types';
import { ImeGuard } from './ImeGuard';
import { ProxyInput } from './ProxyInput';
import { getWindowsBuild } from './platformInfo';
import { copyToClipboard, createPasteHandler, pasteText } from './copyPaste';
import { announceRendererChange, registerInstance, unregisterInstance } from './instanceRegistry';
import { leaveGpu, takeGpu, type GpuUser } from './gpuPool';
import { WriteQueue } from './WriteQueue';
import { Csi3JStripper } from './scrollbackGuard';
import { CursorGuard } from './cursorGuard';
import { flog } from '../diag/focusLog';
import { parseOsc52CopyPayload } from './osc52';
import { activityStore } from '../stores/activityStore.svelte';
import { sessionsStore } from '../stores/sessionsStore.svelte';
import { WheelScroller } from './wheelScroll';
import { createLinkHandler } from './linkHandler';
import { BellNotifier } from './bellNotifier';
import { keepAltScreenWithoutScrollback } from '../../../../shared/altScreenCapacity';
import {
  clampFontSize, clampLineHeight, normalizeFontFamily, type TerminalAppearance,
} from './appearance';

/** Shared across instances so a remount doesn't reset a session's bell throttle. */
const bellNotifier = new BellNotifier();

/** Search defaults: case-insensitive with VS Code-ish match highlighting.
 *  The overview-ruler colors are required whenever `decorations` is given. */
const SEARCH_OPTIONS = {
  caseSensitive: false,
  decorations: {
    matchBackground: '#44546b',
    activeMatchBackground: '#b58900',
    matchOverviewRuler: '#8895aa',
    activeMatchColorOverviewRuler: '#b58900',
  },
} as const;

/** TUI(대체 화면) 휠 스크롤 감도 배율. 1 = xterm 기본, 0.5 = 절반 속도.
 *  CLI로 가는 마우스 휠 신호 빈도를 이 비율로 낮춘다. */
const TUI_WHEEL_FACTOR = 0.5;

/** A click this soon after the window regained focus counts as the click that
 *  activated the window — swallowed like a pane-focusing click. */
const FOCUS_CLICK_WINDOW_MS = 300;

/** After a lost GPU context, how long the tab stays on the DOM renderer, and
 *  after how many losses for good. */
const GPU_RETRY_MS = 60_000;
const GPU_MAX_LOSSES = 3;
/** Counts PTY sizes confirmed by the daemon, across all terminals. */
let ptySizeConfirmations = 0;

export class TerminalInstance implements GpuUser {
  /** xterm stopped drawing for good (WriteQueueHost.onStalled): the owner
   *  makes a new instance, which replays the log. */
  onStalled: (() => void) | null = null;
  private webgl: WebglAddon | null = null;
  private gpuLosses = 0;
  private gpuRetryAt = 0;
  private readonly term: Terminal;
  private readonly unsubscribeWs: () => void;
  private readonly pasteHandler: (ev: ClipboardEvent) => void;
  private readonly imeGuard: ImeGuard;
  private readonly proxyInput: ProxyInput;
  private readonly focusRedirect: () => void;
  private readonly focusClickGuard: (ev: MouseEvent) => void;
  private readonly windowFocusHandler: () => void;
  private wheelCapture: ((ev: WheelEvent) => void) | null = null;
  /** performance.now() of the last window focus — a click right after it is
   *  the click that brought the app back, not a click aimed at the CLI. */
  private windowFocusedAt = 0;
  private readonly visibilityHandler: () => void;
  private readonly pageErrorHandler: () => void;
  private readonly osc52Handler: IDisposable;
  private readonly bellHandler: IDisposable;
  private readonly fitAddon: FitAddon;
  private readonly searchAddon: SearchAddon;
  private lastSeq = 0;
  /** PTY output → xterm: coalescing, back-pressure, the attach replay (WriteQueue.ts). */
  private readonly writeQueue: WriteQueue;
  /** Wall-clock of the initial `attach` send, used to log replay timing. */
  private attachStartedAt = 0;

  // codex trims its inline history with CSI 2J + CSI 3J; stripping the 3J
  // preserves local scrollback (see scrollbackGuard.ts). null = pass-through.
  private readonly scrollbackGuard: Csi3JStripper | null;
  // Cursor calmness for TUI redraw storms + blink authority (see cursorGuard.ts).
  private readonly cursorGuard: CursorGuard;
  /** PTY size as last confirmed by the daemon (spawn/resize events). */
  private ptyDims: { cols: number; rows: number } | null = null;
  /** When ptyDims was last confirmed (see ResizeMeasurer.confirmedAt). */
  private ptyDimsAt = 0;
  /** Normal-buffer wheel → lines (delta-proportional, fast-spin damped). */
  private readonly wheel = new WheelScroller();

  constructor(
    private readonly el: HTMLElement,
    private readonly ws: WsClient,
    private readonly sid: string,
    scrollback: number,
    cursorBlink: boolean,
    appearance?: Partial<TerminalAppearance>,
    onReplayDone?: () => void,
    stripClearScrollback = false,
    /** codex tab: pastes are encoded for its console-event input on Windows
     *  (see encodePasteForCodex). */
    private readonly codexInput = false,
    /** Withhold trailing show-cursor tails (CursorGuard fix 1). Off for
     *  claude tabs, whose spinner frames already end at the composer. */
    holdCursorShow = true,
  ) {
    this.scrollbackGuard = stripClearScrollback ? new Csi3JStripper() : null;
    this.cursorGuard = new CursorGuard({
      blinkAllowed: () => cursorBlink,
      holdShow: holdCursorShow,
      // A withheld show-cursor tail re-enters the normal write queue so it
      // stays ordered behind any text that arrived in the meantime.
      emit: (tail) => this.writeQueue.enqueue(tail),
    });
    this.writeQueue = new WriteQueue({
      write: (data, done) => this.term.write(data, done),
      // Composition-during-output desync detection wants to know when bytes
      // arrive (ImeGuard).
      beforeWrite: () => this.imeGuard.onPtyOutput(),
      refresh: () => this.term.refresh(0, this.term.rows - 1),
      scrollToBottom: () => this.term.scrollToBottom(),
      takeHeldTail: () => this.cursorGuard.flush(),
      isHidden: () => document.visibilityState === 'hidden',
      onReplayDone: onReplayDone ?? (() => { /* default noop */ }),
      onStalled: () => this.onStalled?.(),
    }, this.sid.slice(-8));
    // Font + theme aligned with the Electron build (ai-explorer) so the two
    // viewers render the same. `lineHeight: 1.0` matches the desktop app's
    // tighter spacing — xterm's default 1.2 was leaving extra row padding
    // that made the web client feel airier and slightly off compared to the
    // desktop one. Full VS Code dark palette pinned here so ANSI colors
    // don't fall back to xterm's defaults (which differ slightly in red /
    // green / blue saturation).
    this.term = new Terminal({
      // Appearance comes from Settings (clamped defensively — the values
      // ultimately live in a hand-editable config.json). Defaults match the
      // Electron build: Consolas 14px, lineHeight 1.0.
      fontFamily: normalizeFontFamily(appearance?.fontFamily),
      fontSize: clampFontSize(appearance?.fontSize),
      lineHeight: clampLineHeight(appearance?.lineHeight),
      // Defaults off (see settingsStore.cursorBlink). xterm's 500ms blink
      // timer fights with codex/claude/agy's own cursor toggling during
      // streaming output. Users can opt in via Settings.
      cursorBlink,
      cursorStyle: 'block',
      scrollback,
      allowProposedApi: true,
      allowTransparency: false,
      linkHandler: createLinkHandler(() => this.focus()),
      // The PTY is always ConPTY on Windows (node-pty's default backend,
      // never overridden — see realPtyFactory.ts). Reporting {backend,
      // buildNumber} lets xterm decide whether ConPTY's build emits correct
      // native line-wrap sequences (>=21376) or needs its reflow-disabled
      // wrap heuristics. Without this, dragging a selection across a wrapped
      // row can miss the start of the next line — xterm's assumed wrap
      // boundary doesn't match what ConPTY actually sent. null (non-Windows,
      // or the health fetch hasn't landed yet) omits the option entirely.
      ...(getWindowsBuild() !== null
        ? { windowsPty: { backend: 'conpty' as const, buildNumber: getWindowsBuild()! } }
        : {}),
      theme: {
        background: '#1e1e1e',
        foreground: '#d4d4d4',
        cursor: '#d4d4d4',
        selectionBackground: '#264f78',
        black: '#1e1e1e',
        red: '#f44747',
        green: '#6a9955',
        yellow: '#d7ba7d',
        blue: '#569cd6',
        magenta: '#c586c0',
        cyan: '#4ec9b0',
        white: '#d4d4d4',
        brightBlack: '#808080',
        brightRed: '#f44747',
        brightGreen: '#6a9955',
        brightYellow: '#d7ba7d',
        brightBlue: '#569cd6',
        brightMagenta: '#c586c0',
        brightCyan: '#4ec9b0',
        brightWhite: '#ffffff',
        // xterm 6 draws its own scrollbar (not the viewport's native one), so
        // its colors come from the theme — the same greys the app's other
        // scrollbars use (see app.css).
        scrollbarSliderBackground: '#555555',
        scrollbarSliderHoverBackground: '#777777',
        scrollbarSliderActiveBackground: '#888888',
      },
    });
    this.term.open(el);
    // Full-screen TUIs (claude/codex) draw on the alternate screen, which has
    // no local scrollback — wheel goes to the CLI and it scrolls its own
    // history. Nothing to scroll there, so xterm shows no scrollbar; this class
    // stays for TerminalView, which hides any leftover one.
    const markAltScreen = (): void => {
      el.classList.toggle('alt-screen', this.term.buffer.active.type === 'alternate');
    };
    this.term.buffer.onBufferChange(markAltScreen);
    markAltScreen();
    // Without this a full-screen CLI replayed at a smaller size than the
    // terminal had before can end up drawn rotated (altScreenCapacity.ts).
    keepAltScreenWithoutScrollback(this.term);
    this.ensureGpu();
    // FitAddon is used only for proposeDimensions() (xterm's real measured
    // cell size → how many cols/rows fit the host). Pane applies the result
    // to this xterm immediately (resizeLocal) and then tells the PTY — there
    // is a single viewer, so the screen no longer waits for the daemon echo.
    this.fitAddon = new FitAddon();
    this.term.loadAddon(this.fitAddon);
    // Scrollback search (Ctrl+F). The addon only acts when the search API
    // below is called from TerminalView's search bar — zero overhead otherwise.
    this.searchAddon = new SearchAddon();
    this.term.loadAddon(this.searchAddon);
    registerInstance(this.sid, {
      proposeDimensions: () => {
        // Asked whenever the tab is shown: get the GPU renderer (back) before
        // measuring, its cell is a little narrower than the DOM one's.
        this.ensureGpu();
        const d = this.fitAddon.proposeDimensions();
        if (!d || !Number.isFinite(d.cols) || !Number.isFinite(d.rows)) return null;
        return { cols: d.cols, rows: d.rows };
      },
      currentDimensions: () => this.ptyDims ?? { cols: this.term.cols, rows: this.term.rows },
      confirmedAt: () => this.ptyDimsAt,
      resizeLocal: (cols: number, rows: number) => {
        if (cols === this.term.cols && rows === this.term.rows) return;
        try { this.term.resize(cols, rows); } catch { /* xterm not ready */ }
      },
      scrollToBottom: () => {
        try { this.term.scrollToBottom(); } catch { /* not mounted yet */ }
      },
      focus: () => this.focus(),
    });

    // VS Code-style IME proxy. xterm's default DOM textarea leaks partial
    // Korean jamo into the PTY mid-composition, so we route typing through a
    // sibling textarea that only forwards the composed result on
    // compositionend. ImeGuard stays attached to xterm's textarea as a safety
    // net for the case where focus drifts back there (e.g. via term.focus()
    // from xterm internals).
    //
    // The proxy container is position:absolute, so the parent needs to be a
    // positioned containing block — set it inline instead of touching the
    // upstream .terminal-container CSS rule (which also wants overflow:auto
    // for the no-wrap fallback).
    el.style.position = 'relative';
    this.imeGuard = new ImeGuard(this.term);
    this.imeGuard.attach();
    this.proxyInput = new ProxyInput(
      (data) => this.ws.send({ t: 'write', sid: this.sid, data }),
      (ev) => { this.onCtrlC(ev.shiftKey); ev.preventDefault(); },
      () => this.term.scrollToBottom(),
    );
    this.proxyInput.attach(el);

    // xterm focuses its own helper textarea on click and at various internal
    // moments (e.g. after term.paste). Redirect every such focus to the proxy
    // textarea so the user's next keystroke goes through composition isolation
    // and not through the leaky path. RAF to avoid recursion (focus → handler
    // → focus on other element → blur original → ...).
    const helperTa = this.term.textarea;
    this.focusRedirect = () => {
      requestAnimationFrame(() => {
        // Something else took the focus since (a quick click on a link opens
        // its question within the same frame): leave it there.
        const now = document.activeElement;
        if (now && now !== helperTa && now !== document.body) return;
        this.proxyInput.focus();
      });
    };
    helperTa?.addEventListener('focus', this.focusRedirect);

    // Focusing click. claude/codex turn on mouse tracking (?1000h/?1006h), so
    // xterm forwards every click to the CLI — which moves its input cursor to
    // the clicked cell. The click that merely focuses this terminal (pane
    // switch, or returning from another window) must not do that: swallow it
    // before xterm sees it and just focus, leaving the cursor at the end of
    // the input. Clicks on an already-focused terminal pass through.
    this.windowFocusHandler = () => { this.windowFocusedAt = performance.now(); };
    window.addEventListener('focus', this.windowFocusHandler);
    this.focusClickGuard = (ev: MouseEvent) => {
      if (ev.button !== 0 || ev.shiftKey) return; // shift+drag = selection
      if (this.term.modes.mouseTrackingMode === 'none') return;
      const focusing = !this.proxyInput.hasFocus()
        || performance.now() - this.windowFocusedAt < FOCUS_CLICK_WINDOW_MS;
      if (!focusing) return;
      ev.preventDefault();
      ev.stopPropagation();
      flog('focus-click-swallowed', { sid: this.sid.slice(-6) });
      this.proxyInput.focus();
      // stopPropagation also hid the press from the pane (it marks itself
      // focused on mousedown) — re-raise it above the terminal element.
      el.parentElement?.dispatchEvent(new MouseEvent('mousedown', ev));
    };
    el.addEventListener('mousedown', this.focusClickGuard, true);
    // No focus here: a tab opened or moved in the background makes its
    // terminal too. Whoever shows it decides (TerminalView's takesKeyboard,
    // Pane's and GroupSlot's focus effects).

    // Clipboard:
    //   Ctrl+C / Ctrl+Shift+C → copy the current xterm selection. In AI tabs
    //     Ctrl+C never sends ^C — too easy to kill the CLI by reflex (Esc
    //     stops claude/codex). Shell tabs interrupt when nothing is selected
    //     (see onCtrlC).
    //   Ctrl+V / Ctrl+Shift+V → fall through to the native browser paste
    //     event below, which works even over plain HTTP (no clipboard read
    //     permission required because the user gesture carries the data).
    this.term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      const isCtrl = ev.ctrlKey && !ev.altKey && !ev.metaKey;
      if (!isCtrl) return true;
      // Match by both logical key (ev.key) and physical key (ev.code). With
      // an IME on (Korean composition, dead keys, etc.) ev.key may be the
      // composed character instead of 'c' / 'v', letting Ctrl+C slip through
      // as a literal ^C to the PTY and kill the running CLI. ev.code stays
      // 'KeyC' / 'KeyV' regardless of IME state.
      const keyName = ev.key.toLowerCase();
      const isC = keyName === 'c' || ev.code === 'KeyC';
      const isV = keyName === 'v' || ev.code === 'KeyV';
      if (isC) {
        this.onCtrlC(ev.shiftKey);
        return false;
      }
      if (isV) {
        // Prevent xterm from also mapping Ctrl+V to its ^V control char;
        // the paste event listener below will deliver the clipboard data.
        return false;
      }
      return true;
    });

    // OSC 52 "set clipboard" — claude/codex/agy each implement their own
    // mouse-drag-selects-and-copies feature (their app-mouse-tracking mode
    // means a drag never reaches xterm's own selection, so Ctrl+C above has
    // nothing to copy; the CLI compensates by sending this sequence itself).
    // Without a handler, xterm silently drops it — the CLI's "copied N chars"
    // message is then a lie in this app. Read requests ("?") are refused; see
    // parseOsc52CopyPayload's doc comment for why.
    this.osc52Handler = this.term.parser.registerOscHandler(52, (data) => {
      // A copy in replayed history was made back then; consume it unused.
      if (this.writeQueue.historyPending) return true;
      const text = parseOsc52CopyPayload(data);
      if (text === null) return false;
      if (window.isSecureContext && navigator.clipboard?.writeText) {
        return navigator.clipboard.writeText(text).then(() => true).catch(() => {
          console.error('[xterm] OSC 52 copy failed: clipboard.writeText rejected', { sid: this.sid });
          return false;
        });
      }
      return false;
    });

    // Terminal bell (BEL) — claude/codex ring it when they want attention
    // (task done, permission prompt waiting). Surface it as a desktop
    // notification when the user isn't looking (throttled per session), and
    // as an activity dot when the tab is hidden. Replay bells are history.
    this.bellHandler = this.term.onBell(() => {
      if (this.writeQueue.inReplay || this.writeQueue.historyPending) return;
      if (this.el.offsetParent === null) activityStore.mark(this.sid);
      const row = sessionsStore.sessions.find((s) => s.id === this.sid);
      bellNotifier.onBell(this.sid, row?.tabLabel ?? row?.tool ?? '세션');
    });

    // Wheel handling depends on the active screen buffer:
    //  - Normal buffer (shell, plain scrolling output): scroll xterm's local
    //    scrollback and DON'T forward to the CLI. agy in particular hijacks
    //    wheel for input-history navigation, which breaks the expectation that
    //    "wheel = scroll terminal output".
    //  - Alternate screen (full-screen TUIs: claude / codex / agy): there is
    //    NO local scrollback, so a local scrollLines() is a silent no-op that
    //    swallows the wheel entirely (wheel appears dead). Forward the event to
    //    the CLI instead (return true) so the TUI can scroll its own pane via
    //    mouse tracking.
    // Horizontal wheel always falls through so the outer .terminal-container's
    // overflow:auto can scroll PTY content wider than the viewport.
    //
    // xterm 6 scrolls its own scrollable element on wheel, and that element sits
    // BELOW term.element — the custom handler (called from a term.element
    // listener) never runs in the normal buffer: the built-in scroll takes the
    // event first (and stops it). The built-in scroll skips events whose default
    // is already prevented, so the normal buffer is handled by a capture-phase
    // listener on the host element instead, which scrolls by WheelScroller's
    // lines (Alt = page) and keeps the built-in one out.
    this.wheelCapture = (ev: WheelEvent): void => {
      if (ev.deltaY === 0) return;
      if (this.term.buffer.active.type === 'alternate') return; // handled below
      ev.preventDefault();
      const lines = this.wheel.lines(ev, this.term.rows);
      if (lines !== 0) this.term.scrollLines(lines);
    };
    el.addEventListener('wheel', this.wheelCapture, { capture: true, passive: false });
    this.term.attachCustomWheelEventHandler((ev) => {
      if (ev.deltaY === 0) return true;
      if (this.term.buffer.active.type === 'alternate') {
        // Alternate screen (claude/codex/agy TUI): xterm turns each wheel
        // event into one mouse-wheel signal to the CLI. Fast wheels/trackpads
        // emit many events in a burst, so scroll distance tracks input
        // density — "속도에 따라 다르게" 느껴지는 원인. Re-dispatch a scaled
        // copy so xterm's own line accumulation (getLinesScrolled) advances
        // at TUI_WHEEL_FACTOR of the rate; the mouse encoding stays xterm's.
        // Our re-dispatched event carries a flag so it passes straight through.
        if ((ev as WheelEvent & { __aiScaled?: boolean }).__aiScaled) return true;
        ev.preventDefault();
        const scaled = new WheelEvent('wheel', {
          deltaX: ev.deltaX,
          deltaY: ev.deltaY * TUI_WHEEL_FACTOR,
          deltaZ: ev.deltaZ,
          deltaMode: ev.deltaMode,
          clientX: ev.clientX,
          clientY: ev.clientY,
          bubbles: true,
          cancelable: true,
        });
        (scaled as WheelEvent & { __aiScaled?: boolean }).__aiScaled = true;
        (ev.target as EventTarget | null)?.dispatchEvent(scaled);
        return false;
      }
      // Normal buffer: already scrolled by wheelCapture. Never forwarded to
      // the CLI (see above).
      ev.preventDefault();
      return false;
    });

    // Paste via the browser's native paste event (copyPaste.ts). This works in
    // non-secure contexts: the user gesture is implicit in the event, so
    // `clipboardData` is populated without needing `navigator.clipboard
    // .readText` permission. Plain text is left to xterm's own listener, which
    // wraps it in bracketed-paste sequences; file references and codex's
    // encoded pastes are taken over there.
    this.pasteHandler = createPasteHandler({
      el: this.el,
      codexPasteActive: () => this.codexPasteActive(),
      paste: (text) => this.pasteText(text),
    });
    document.addEventListener('paste', this.pasteHandler, true);

    this.term.onData((data) => {
      this.ws.send({ t: 'write', sid: this.sid, data });
    });

    this.unsubscribeWs = this.ws.subscribe(this.sid, (msg) => this.onMessage(msg));
    this.attachStartedAt = performance.now();
    this.ws.send({ t: 'attach', sid: this.sid, fromSeq: 1 });
    this.writeQueue.startReplayWatchdog();

    // When the tab becomes hidden, requestAnimationFrame is throttled to ~1Hz,
    // which would stall the write queue and grow its buffer unbounded.
    // Drain synchronously so xterm absorbs everything we have buffered; its
    // parser runs on microtasks (not RAF), so this is safe in a hidden tab.
    this.visibilityHandler = () => {
      if (document.visibilityState !== 'visible') this.writeQueue.drainAllForHidden();
    };
    document.addEventListener('visibilitychange', this.visibilityHandler);
    this.pageErrorHandler = () => this.writeQueue.pageError();
    window.addEventListener('error', this.pageErrorHandler);
  }

  /** GPU (WebGL) renderer. The DOM renderer draws Unicode block-element
   *  glyphs (█▛▜▝▐▀, U+2580–259F) from the font, so a font whose block glyphs
   *  don't fill the cell exactly — or sub-pixel cell boundaries — leaves seams
   *  between them. Claude Code's startup logo is built entirely from those
   *  blocks and looked "찌그러진" as a result. The WebGL renderer draws blocks
   *  and box-drawing chars as real rectangles, font-independent, so the seams
   *  disappear (xterm 6 dropped the canvas renderer that did this before).
   *  No WebGL2, the context lost (GPU reset), or given up to tabs shown more
   *  recently (gpuPool): disposing the addon hands drawing back to the DOM
   *  renderer — seams again, nothing else lost.
   *
   *  Only for a tab on screen; a hidden one gets it when it is shown. */
  private ensureGpu(): void {
    if (!this.isShown()) return;
    if (this.webgl) { takeGpu(this); return; }
    if (this.gpuLosses >= GPU_MAX_LOSSES || Date.now() < this.gpuRetryAt) return;
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        console.warn('[terminal] webgl context lost, falling back to the DOM renderer');
        this.gpuLosses++;
        this.gpuRetryAt = Date.now() + GPU_RETRY_MS;
        leaveGpu(this);
        this.dropGpu();
        // The DOM renderer's cell is wider than the WebGL one's: re-fit.
        announceRendererChange(this.sid);
      });
      this.term.loadAddon(webgl);
      this.webgl = webgl;
      takeGpu(this);
    } catch (err) {
      this.gpuLosses = GPU_MAX_LOSSES;
      console.warn('[terminal] webgl renderer unavailable, using the DOM renderer', err);
    }
  }

  isShown(): boolean { return this.el.offsetParent !== null; }

  dropGpu(): void {
    const webgl = this.webgl;
    this.webgl = null;
    try { webgl?.dispose(); } catch (err) { console.warn('[terminal] webgl dispose failed', err); }
  }

  private onMessage(msg: ServerWsMsg): void {
    if (msg.t === 'replay-end') {
      this.writeQueue.endReplay();
      return;
    }
    if (msg.t !== 'event') return;
    if (msg.seq <= this.lastSeq) return;
    this.lastSeq = msg.seq;
    if (msg.kind === 'output') {
      const data = msg.payload['data'];
      if (typeof data === 'string') this.queueWrite(data);
      // Activity dot: live output landing on a hidden tab (its slot is
      // display:none → offsetParent null). Replay is history, not news —
      // marking during it would light up every background tab on app load.
      if (!this.writeQueue.inReplay && this.el.offsetParent === null) {
        activityStore.mark(this.sid);
      }
    } else if (msg.kind === 'spawn' || msg.kind === 'resize') {
      // Record the PTY's confirmed size, and apply it to the grid. During
      // replay this re-creates the widths history was written at; live, it
      // is the echo of a size Pane already applied locally (a no-op).
      const cols = msg.payload['cols'];
      const rows = msg.payload['rows'];
      if (typeof cols === 'number' && typeof rows === 'number' && cols > 0 && rows > 0) {
        this.ptyDims = { cols, rows };
        this.ptyDimsAt = ++ptySizeConfirmations;
        if (cols !== this.term.cols || rows !== this.term.rows) {
          try { this.term.resize(cols, rows); } catch { /* xterm not ready */ }
        }
      }
    }
  }

  dispose(): void {
    unregisterInstance(this.sid);
    this.osc52Handler.dispose();
    this.bellHandler.dispose();
    document.removeEventListener('paste', this.pasteHandler, true);
    document.removeEventListener('visibilitychange', this.visibilityHandler);
    window.removeEventListener('error', this.pageErrorHandler);
    this.term.textarea?.removeEventListener('focus', this.focusRedirect);
    this.el.removeEventListener('mousedown', this.focusClickGuard, true);
    if (this.wheelCapture) this.el.removeEventListener('wheel', this.wheelCapture, true);
    window.removeEventListener('focus', this.windowFocusHandler);
    this.writeQueue.dispose();
    this.cursorGuard.dispose();
    this.imeGuard.detach();
    this.proxyInput.detach();
    this.unsubscribeWs();
    this.ws.send({ t: 'detach', sid: this.sid });
    leaveGpu(this);
    this.term.dispose();
  }

  /** PTY output → scrollback guard → cursor guard → write queue. */
  private queueWrite(data: string): void {
    const stripped = this.scrollbackGuard ? this.scrollbackGuard.push(data) : data;
    this.writeQueue.enqueue(this.cursorGuard.push(stripped));
  }

  /** Programmatic focus from outside (Pane.svelte's pane-focused effect).
   *  Routes through the proxy so the user's next keystroke flows through the
   *  composition-isolated path. */
  focus(): void {
    flog('inst-focus', { sid: this.sid.slice(-6) });
    this.proxyInput.focus();
  }

  // ─── Scrollback search (driven by TerminalView's Ctrl+F bar) ───────────
  // Case-insensitive; matches get highlight decorations (allowProposedApi is
  // on) and the active match is selected + scrolled into view by the addon.

  findNext(query: string, incremental = false): boolean {
    if (!query) return false;
    return this.searchAddon.findNext(query, { ...SEARCH_OPTIONS, incremental });
  }

  findPrevious(query: string): boolean {
    if (!query) return false;
    return this.searchAddon.findPrevious(query, SEARCH_OPTIONS);
  }

  /** Clear match highlights + selection when the search bar closes. */
  clearSearch(): void {
    this.searchAddon.clearDecorations();
    this.term.clearSelection();
  }

  /** codex tab on a Windows host — its pastes need encodePasteForCodex. */
  private codexPasteActive(): boolean {
    return this.codexInput && getWindowsBuild() !== null;
  }

  /** Paste text into this terminal: encoded key events for codex on
   *  Windows, xterm's bracketed paste for everything else. */
  private pasteText(text: string): void {
    pasteText(
      this.term, this.codexPasteActive(),
      (data) => this.ws.send({ t: 'write', sid: this.sid, data }), text,
    );
  }

  /**
   * Ctrl+C from either key path. A selection is copied. In a shell tab a
   * plain Ctrl+C with nothing selected interrupts the running command (^C),
   * as in Windows Terminal — otherwise a `ping -t` or dev server could only
   * be stopped by closing the tab. After a copy there the selection is
   * cleared, or it would swallow every following Ctrl+C. AI tabs keep the
   * copy-only behaviour; Ctrl+Shift+C is always copy-only.
   */
  private onCtrlC(shift: boolean): void {
    const isShell = sessionsStore.sessions.find((s) => s.id === this.sid)?.tool === 'shell';
    if (this.term.getSelection()) {
      this.copySelection();
      if (isShell) this.term.clearSelection();
      return;
    }
    if (isShell && !shift) {
      this.term.scrollToBottom();
      this.ws.send({ t: 'write', sid: this.sid, data: '\x03' });
    }
  }

  /** Copy the current xterm selection to the system clipboard (copyPaste.ts). */
  private copySelection(): void {
    copyToClipboard(this.term.getSelection(), this.el, this.sid);
  }
}
