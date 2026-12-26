/**
 * Behavior pin for TerminalInstance's output path (write queue, replay) and
 * its clipboard paths — written BEFORE those parts moved into WriteQueue.ts /
 * copyPaste.ts and kept unchanged afterwards: it drives the instance only
 * through its public surface (ws message in → term.write out, DOM events).
 *
 * xterm itself is faked: jsdom has no layout, and what matters here is which
 * strings reach `term.write`, in what order, and when each write's callback
 * lets the next one go.
 */
import { stubHost } from '../testHost';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  interface Written { data: string; cb?: () => void }
  class FakeTerminal {
    static all: FakeTerminal[] = [];
    opts: Record<string, unknown>;
    written: Written[] = [];
    textarea: HTMLTextAreaElement | undefined;
    rows = 24;
    cols = 80;
    buffer = { active: { type: 'normal' }, onBufferChange: (): { dispose(): void } => ({ dispose() {} }) };
    modes = { mouseTrackingMode: 'none' };
    parser = {
      oscHandlers: new Map<number, (d: string) => boolean | Promise<boolean>>(),
      registerOscHandler(n: number, fn: (d: string) => boolean | Promise<boolean>): { dispose(): void } {
        this.oscHandlers.set(n, fn);
        return { dispose() {} };
      },
    };
    keyHandler: ((ev: KeyboardEvent) => boolean) | null = null;
    bellHandler: (() => void) | null = null;
    selection = '';
    pasted: string[] = [];
    scrolledToBottom = 0;
    disposed = false;
    resized: [number, number][] = [];
    constructor(opts: Record<string, unknown>) { this.opts = opts; FakeTerminal.all.push(this); }
    open(el: HTMLElement): void { this.textarea = document.createElement('textarea'); this.textarea.className = 'xterm-helper-textarea'; el.appendChild(this.textarea); }
    loadAddon(): void {}
    attachCustomKeyEventHandler(fn: (ev: KeyboardEvent) => boolean): void { this.keyHandler = fn; }
    attachCustomWheelEventHandler(): void {}
    onBell(fn: () => void): { dispose(): void } { this.bellHandler = fn; return { dispose() {} }; }
    onData(): { dispose(): void } { return { dispose() {} }; }
    write(data: string, cb?: () => void): void { this.written.push({ data, ...(cb ? { cb } : {}) }); }
    scrollToBottom(): void { this.scrolledToBottom++; }
    scrollLines(): void {}
    refresh(): void {}
    resize(c: number, r: number): void { this.cols = c; this.rows = r; this.resized.push([c, r]); }
    getSelection(): string { return this.selection; }
    clearSelection(): void { this.selection = ''; }
    paste(text: string): void { this.pasted.push(text); }
    dispose(): void { this.disposed = true; }
    /** Acknowledge (parse-complete) the oldest write that is still waiting. */
    ack(): boolean {
      const w = this.written.find((x) => x.cb);
      if (!w) return false;
      const cb = w.cb!;
      delete w.cb;
      cb();
      return true;
    }
    get text(): string { return this.written.map((w) => w.data).join(''); }
  }
  class FakeAddon { proposeDimensions(): undefined { return undefined; } onContextLoss(): { dispose(): void } { return { dispose() {} }; } dispose(): void {} }
  class FakeWebgl {
    static all: FakeWebgl[] = [];
    lost: (() => void) | null = null;
    disposed = false;
    constructor() { FakeWebgl.all.push(this); }
    onContextLoss(cb: () => void): { dispose(): void } { this.lost = cb; return { dispose() {} }; }
    dispose(): void { this.disposed = true; }
  }
  return { FakeTerminal, FakeAddon, FakeWebgl };
});

vi.mock('@xterm/xterm', () => ({ Terminal: h.FakeTerminal }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: h.FakeAddon }));
vi.mock('@xterm/addon-search', () => ({ SearchAddon: h.FakeAddon }));
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: h.FakeWebgl }));

import { TerminalInstance } from './TerminalInstance';
import { toastStore } from '../stores/toastStore.svelte';
import { setWindowsBuild } from './platformInfo';
import { WIN32_CTRL_J } from './win32Input';
import { getInstance, onRendererChange } from './instanceRegistry';
import type { ServerWsMsg } from '../api/types';

const { FakeTerminal } = h;
type FakeTerminal = InstanceType<typeof h.FakeTerminal>;

class FakeWs {
  handlers = new Map<string, (m: ServerWsMsg) => void>();
  sent: unknown[] = [];
  send(m: unknown): void { this.sent.push(m); }
  subscribe(sid: string, fn: (m: ServerWsMsg) => void): () => void {
    this.handlers.set(sid, fn);
    return () => { this.handlers.delete(sid); };
  }
  deliver(sid: string, msg: unknown): void { this.handlers.get(sid)?.(msg as ServerWsMsg); }
}

let rafQueue: { id: number; cb: () => void }[];
let rafId: number;
let visibility: 'visible' | 'hidden';

/** Run the rAF callbacks queued so far (not the ones they queue). */
function frame(): void {
  const run = rafQueue; rafQueue = [];
  for (const r of run) r.cb();
}
async function settle(): Promise<void> { for (let i = 0; i < 12; i++) await Promise.resolve(); }

const SID = 'sess-1';
let ws: FakeWs;
let host: HTMLElement;
let done: ReturnType<typeof vi.fn>;
let inst: TerminalInstance | null;

function make(opts: { codex?: boolean; holdShow?: boolean } = {}): FakeTerminal {
  inst = new TerminalInstance(
    host, ws as never, SID, 500, false, undefined, done as () => void,
    false, opts.codex ?? false, opts.holdShow ?? true,
  );
  return FakeTerminal.all[FakeTerminal.all.length - 1]!;
}
let seq = 0;
const out = (data: string): void => { ws.deliver(SID, { t: 'event', sid: SID, seq: ++seq, kind: 'output', payload: { data } }); };
const replayEnd = (): void => { ws.deliver(SID, { t: 'replay-end', sid: SID }); };

beforeEach(() => {
  vi.useFakeTimers();
  rafQueue = []; rafId = 0; visibility = 'visible'; seq = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { rafQueue.push({ id: ++rafId, cb }); return rafId; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { rafQueue = rafQueue.filter((r) => r.id !== id); });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  document.body.innerHTML = '';
  host = document.createElement('div');
  document.body.appendChild(host);
  FakeTerminal.all.length = 0;
  h.FakeWebgl.all.length = 0;
  ws = new FakeWs();
  done = vi.fn();
  inst = null;
});

afterEach(() => {
  inst?.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (document as unknown as Record<string, unknown>)['visibilityState'];
});

describe('TerminalInstance — replay', () => {
  it('writes nothing before replay-end, then the whole history, then reports done once', async () => {
    const term = make();
    out('hello ');
    out('world');
    frame();
    vi.advanceTimersByTime(1000);
    await settle();
    expect(term.written).toEqual([]);

    replayEnd();
    await settle();
    expect(term.text).toBe('hello world');
    expect(done).not.toHaveBeenCalled(); // not before the parser acknowledged the last chunk
    term.ack();
    await settle();
    expect(done).toHaveBeenCalledTimes(1);
    replayEnd();
    await settle();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('flushes by itself when replay-end never comes (10 s watchdog)', async () => {
    const term = make();
    out('late');
    vi.advanceTimersByTime(9_999);
    await settle();
    expect(term.written).toEqual([]);
    vi.advanceTimersByTime(1);
    await settle();
    expect(term.text).toBe('late');
    term.ack();
    await settle();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('cuts history into chunks of at most 64000 chars, never inside a surrogate pair', async () => {
    const term = make();
    // A pair straddling the 64000 boundary: the high surrogate is char 63999.
    const big = 'a'.repeat(63_999) + '😀' + 'b'.repeat(70_000);
    out(big);
    replayEnd();
    // Each chunk is written only after the previous one is acknowledged.
    for (let i = 0; i < 6 && (term.ack() || i === 0); i++) await settle();
    await settle();
    for (let i = 0; i < 6; i++) { term.ack(); await settle(); }
    expect(term.written.every((w) => w.data.length <= 64_000)).toBe(true);
    expect(term.written.length).toBeGreaterThanOrEqual(3);
    for (const w of term.written) {
      const first = w.data.charCodeAt(0), last = w.data.charCodeAt(w.data.length - 1);
      expect(first >= 0xdc00 && first <= 0xdfff).toBe(false); // no chunk starts with a low surrogate
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false); // none ends with a lone high one
    }
    expect(term.text).toBe(big);
  });

  it('puts the cursor guard\'s withheld show-cursor tail into the history', async () => {
    const term = make({ holdShow: true });
    out('abc\x1b[?25h'); // CursorGuard withholds the trailing show
    replayEnd();
    await settle();
    expect(term.text).toBe('abc\x1b[?25h');
  });

  it('holds live output behind the history until the parser has finished it', async () => {
    const term = make();
    out('history');
    replayEnd();
    await settle();
    out(' live'); // arrives while history is still being parsed
    frame();
    vi.advanceTimersByTime(1000);
    await settle();
    expect(term.text).toBe('history'); // history first; live waits
    term.ack();
    await settle();
    expect(done).toHaveBeenCalledTimes(1);
    frame();
    await settle();
    expect(term.text).toBe('history live');
  });

  it('ignores events whose seq it has already seen', async () => {
    const term = make();
    ws.deliver(SID, { t: 'event', sid: SID, seq: 5, kind: 'output', payload: { data: 'one' } });
    ws.deliver(SID, { t: 'event', sid: SID, seq: 5, kind: 'output', payload: { data: 'dup' } });
    ws.deliver(SID, { t: 'event', sid: SID, seq: 4, kind: 'output', payload: { data: 'old' } });
    replayEnd();
    await settle();
    expect(term.text).toBe('one');
  });

  it('applies spawn/resize sizes to the grid', () => {
    const term = make();
    ws.deliver(SID, { t: 'event', sid: SID, seq: 1, kind: 'spawn', payload: { cols: 100, rows: 30 } });
    ws.deliver(SID, { t: 'event', sid: SID, seq: 2, kind: 'resize', payload: { cols: 90, rows: 20 } });
    expect(term.resized).toEqual([[100, 30], [90, 20]]);
  });

  it('writes and reports nothing once disposed during the history drain', async () => {
    const term = make();
    out('x'.repeat(70_000));
    replayEnd();
    await settle();
    expect(term.written).toHaveLength(1); // first 64000 chars
    inst!.dispose();
    inst = null;
    term.ack();
    await settle();
    vi.advanceTimersByTime(5000);
    frame();
    await settle();
    expect(term.written).toHaveLength(1);
    expect(done).not.toHaveBeenCalled();
    expect(term.disposed).toBe(true);
    expect(ws.sent.at(-1)).toEqual({ t: 'detach', sid: SID });
  });
});

describe('TerminalInstance — live output', () => {
  async function live(): Promise<FakeTerminal> {
    const term = make();
    replayEnd();
    await settle();
    term.ack();
    await settle();
    expect(done).toHaveBeenCalledTimes(1);
    return term;
  }

  it('joins everything that arrived within a frame into one write', async () => {
    const term = await live();
    out('a'); out('b'); out('c');
    expect(term.written).toEqual([]); // not before the frame
    frame();
    expect(term.written.map((w) => w.data)).toEqual(['abc']);
  });

  it('writes the next chunk only after the previous write was acknowledged', async () => {
    const term = await live();
    out('x'.repeat(130_000));
    frame();
    expect(term.written.map((w) => w.data.length)).toEqual([64_000]);
    frame();
    expect(term.written).toHaveLength(1); // still waiting for the ack
    term.ack();
    frame();
    expect(term.written.map((w) => w.data.length)).toEqual([64_000, 64_000]);
    term.ack();
    frame();
    expect(term.written.map((w) => w.data.length)).toEqual([64_000, 64_000, 2_000]);
  });

  it('still writes when animation frames have stopped (250 ms fallback)', async () => {
    const term = await live();
    out('tick');
    vi.advanceTimersByTime(249);
    expect(term.written).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(term.written.map((w) => w.data)).toEqual(['tick']);
    // the rAF leg of the race was cancelled with it: no second write
    frame();
    expect(term.written).toHaveLength(1);
  });

  it('writes synchronously, in one go, while the document is hidden', async () => {
    const term = await live();
    visibility = 'hidden';
    out('one');
    expect(term.written.map((w) => w.data)).toEqual(['one']);
    out('two');
    expect(term.written.map((w) => w.data)).toEqual(['one', 'two']);
  });

  it('drains what piled up when the document becomes hidden', async () => {
    const term = await live();
    out('pending');
    expect(term.written).toEqual([]);
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(term.written.map((w) => w.data)).toEqual(['pending']);
  });

  it('does not write live output synchronously while history is still being parsed', async () => {
    const term = make();
    out('h');
    replayEnd();
    await settle();
    visibility = 'hidden';
    out('live');
    expect(term.text).toBe('h');
    term.ack();
    await settle();
    expect(done).toHaveBeenCalledTimes(1);
    expect(term.text).toBe('hlive'); // released right after the history, synchronously (hidden)
  });

  it('lets a withheld show-cursor tail through after the hold-back time', async () => {
    const term = await live();
    out('text\x1b[?25h');
    frame();
    expect(term.written.map((w) => w.data)).toEqual(['text']);
    term.ack();
    vi.advanceTimersByTime(40); // CursorGuard emits the tail
    frame();
    expect(term.text).toBe('text\x1b[?25h');
  });

  it('strips ESC[3J only for tabs that ask for it (scrollback guard is per tab)', async () => {
    // default tab: untouched
    const term = await live();
    out('a\x1b[3Jb');
    frame();
    expect(term.text).toBe('a\x1b[3Jb');
  });
});

describe('TerminalInstance — OSC 52 and bell are history-aware', () => {
  it('consumes an OSC 52 copy found in history without touching the clipboard', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('isSecureContext', true);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const term = make();
    const osc = term.parser.oscHandlers.get(52)!;
    expect(await osc('c;aGVsbG8=')).toBe(true); // history still pending
    expect(writeText).not.toHaveBeenCalled();
    replayEnd();
    await settle();
    term.ack();
    await settle();
    await osc('c;aGVsbG8=');
    expect(writeText).toHaveBeenCalledWith('hello');
  });
});

// ─── copy and paste ────────────────────────────────────────────────────────

function pasteEvent(init: { text?: string; uriList?: string; files?: File[] }, target: Element): Event {
  const ev = new Event('paste', { bubbles: true, cancelable: true });
  const data: Record<string, string> = { 'text/plain': init.text ?? '', 'text/uri-list': init.uriList ?? '' };
  Object.defineProperty(ev, 'clipboardData', {
    value: { getData: (k: string) => data[k] ?? '', files: init.files ?? [] },
  });
  target.dispatchEvent(ev);
  return ev;
}

describe('TerminalInstance — paste', () => {
  it('turns copied file references into a quoted path list', () => {
    const term = make();
    const ev = pasteEvent({ uriList: 'file:///C:/My%20Docs/a.txt\r\n# comment\r\nfile:///D:/b.txt' }, term.textarea!);
    expect(ev.defaultPrevented).toBe(true);
    expect(term.pasted).toEqual(['"C:\\My Docs\\a.txt" "D:\\b.txt"']);
  });

  it('leaves plain text to xterm', () => {
    const term = make();
    const ev = pasteEvent({ text: 'just text' }, term.textarea!);
    expect(ev.defaultPrevented).toBe(false);
    expect(term.pasted).toEqual([]);
  });

  it('takes the escape bytes out of pasted text, or it could end the bracketed paste itself', () => {
    const term = make();
    const ev = pasteEvent({ text: 'a\x1b[201~\rb\x9b201~c' }, term.textarea!);
    expect(ev.defaultPrevented).toBe(true);
    expect(term.pasted).toEqual(['a[201~\rb201~c']);
    // Nothing left to paste: no empty bracketed paste either.
    const only = pasteEvent({ text: '\x1b' }, term.textarea!);
    expect(only.defaultPrevented).toBe(true);
    expect(term.pasted).toHaveLength(1);
  });

  it('ignores pastes outside its own container', () => {
    const term = make();
    const other = document.createElement('input');
    document.body.appendChild(other);
    pasteEvent({ uriList: 'file:///C:/x.txt' }, other);
    expect(term.pasted).toEqual([]);
  });

  it('paste with only files: asks the daemon for the paths, hints when it has none', async () => {
    const term = make();
    stubHost(() => ({ status: 200, body: JSON.stringify({ paths: [] }) }));
    const ev = pasteEvent({ files: [new File(['x'], 'x.txt')] }, term.textarea!);
    expect(ev.defaultPrevented).toBe(true);
    expect(term.pasted).toEqual([]);
    await vi.waitFor(() => { expect(toastStore.message).not.toBeNull(); });
    expect(toastStore.message).toContain('경로');
  });

  it('codex tab on a non-Windows host: xterm\'s own paste', () => {
    const term = make({ codex: true });
    const ev = pasteEvent({ text: 'abc' }, term.textarea!);
    expect(ev.defaultPrevented).toBe(false);
    expect(term.pasted).toEqual([]);
  });

  it('codex tab on Windows: text goes out as encoded key events, not as a bracketed paste', () => {
    setWindowsBuild(26100);
    try {
      const term = make({ codex: true });
      const ev = pasteEvent({ text: 'a\nb' }, term.textarea!);
      expect(ev.defaultPrevented).toBe(true);
      expect(term.pasted).toEqual([]);
      const writes = ws.sent.filter((m) => (m as { t: string }).t === 'write') as { data: string }[];
      expect(writes).toHaveLength(1);
      expect(writes[0]!.data).toBe(`a${WIN32_CTRL_J}b`); // the line break is Ctrl+J, no bracketed paste
      expect(writes[0]!.data).not.toContain('\x1b[200~');
      expect(term.scrolledToBottom).toBeGreaterThan(0);
    } finally {
      setWindowsBuild(null);
    }
  });

  it('file references on a codex Windows tab are pasted as encoded key events too', () => {
    setWindowsBuild(26100);
    try {
      const term = make({ codex: true });
      pasteEvent({ uriList: 'file:///C:/a.txt' }, term.textarea!);
      expect(term.pasted).toEqual([]);
      expect(ws.sent.some((m) => (m as { t: string }).t === 'write')).toBe(true);
    } finally {
      setWindowsBuild(null);
    }
  });
});

describe('TerminalInstance — copy', () => {
  function keydown(term: FakeTerminal, init: KeyboardEventInit): boolean {
    return term.keyHandler!(new KeyboardEvent('keydown', init));
  }

  beforeEach(() => {
    vi.stubGlobal('isSecureContext', true);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(() => Promise.resolve()) } });
  });

  it('Ctrl+C copies the selection (execCommand first, then the async API) and swallows the key', () => {
    const term = make();
    term.selection = 'picked';
    const exec = vi.fn(() => true);
    (document as unknown as { execCommand: unknown }).execCommand = exec;
    expect(keydown(term, { key: 'c', code: 'KeyC', ctrlKey: true })).toBe(false);
    expect(exec).toHaveBeenCalledWith('copy');
    expect((navigator.clipboard.writeText as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('picked');
  });

  it('a failed copy tells the user', () => {
    const term = make();
    term.selection = 'picked';
    (document as unknown as { execCommand: unknown }).execCommand = vi.fn(() => false);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    toastStore.dismiss();
    keydown(term, { key: 'c', code: 'KeyC', ctrlKey: true });
    expect(toastStore.message).toContain('복사에 실패');
    err.mockRestore();
  });

  it('Ctrl+V is left to the paste event (key swallowed, nothing sent)', () => {
    const term = make();
    expect(keydown(term, { key: 'v', code: 'KeyV', ctrlKey: true })).toBe(false);
    expect(ws.sent.filter((m) => (m as { t: string }).t === 'write')).toEqual([]);
  });

  it('other keys pass through to xterm', () => {
    const term = make();
    expect(keydown(term, { key: 'a', code: 'KeyA', ctrlKey: true })).toBe(true);
    expect(keydown(term, { key: 'c', code: 'KeyC' })).toBe(true);
  });
});

describe('TerminalInstance — GPU renderer', () => {
  const show = (on: boolean): void => {
    Object.defineProperty(host, 'offsetParent', { configurable: true, get: () => (on ? document.body : null) });
  };
  beforeEach(() => show(true));

  it('loads the WebGL renderer, for a tab on screen only; a hidden one gets it when measured on screen', () => {
    show(false);
    make();
    getInstance(SID)!.proposeDimensions();
    expect(h.FakeWebgl.all).toHaveLength(0);
    show(true);
    getInstance(SID)!.proposeDimensions();
    getInstance(SID)!.proposeDimensions();
    expect(h.FakeWebgl.all).toHaveLength(1);
  });

  it('given up while hidden, it is made anew when shown', () => {
    make();
    show(false);
    inst!.dropGpu();
    expect(h.FakeWebgl.all[0]!.disposed).toBe(true);
    show(true);
    getInstance(SID)!.proposeDimensions();
    expect(h.FakeWebgl.all).toHaveLength(2);
  });

  it('on a lost context: drops the addon (DOM renderer takes over) and announces it so the grid is re-fitted', () => {
    make();
    const seen: string[] = [];
    const off = onRendererChange((sid) => seen.push(sid));
    const gl = h.FakeWebgl.all[0]!;
    gl.lost!();
    off();
    expect(gl.disposed).toBe(true);
    expect(seen).toEqual([SID]);
    // Not at once again (the re-fit measures right away), later yes, and
    // after three losses no more.
    const measure = (): void => { getInstance(SID)!.proposeDimensions(); };
    measure();
    expect(h.FakeWebgl.all).toHaveLength(1);
    for (let n = 2; n <= 4; n++) {
      vi.advanceTimersByTime(61_000);
      measure();
      h.FakeWebgl.all.at(-1)!.lost!();
    }
    expect(h.FakeWebgl.all).toHaveLength(3);
  });
});

describe('TerminalInstance — xterm stops taking writes', () => {
  it('a page error with a write pending is reported within seconds; one without is not', async () => {
    const term = make();
    const stalled = vi.fn();
    inst!.onStalled = stalled;
    window.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(5_000);
    expect(stalled).not.toHaveBeenCalled();
    out('x');
    replayEnd();
    await settle();
    expect(term.text).toBe('x');
    window.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(2_100);
    expect(stalled).not.toHaveBeenCalled(); // asked once more
    vi.advanceTimersByTime(1_000);
    expect(stalled).toHaveBeenCalledTimes(1);
  });
});

describe('TerminalInstance — keyboard after a click', () => {
  it('xterm\'s own input box hands the keyboard to the app\'s', () => {
    const term = make();
    term.textarea!.focus();
    frame();
    expect(document.activeElement).not.toBe(term.textarea);
    expect(host.contains(document.activeElement)).toBe(true);
    expect(document.activeElement!.tagName).toBe('TEXTAREA');
  });

  it('a window opened by that click within the same frame keeps the keyboard', () => {
    const term = make();
    const button = document.body.appendChild(document.createElement('button'));
    term.textarea!.focus();
    button.focus();
    frame();
    expect(document.activeElement).toBe(button);
  });
});
