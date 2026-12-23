/**
 * Test harness for terminal replay checks: the xterm that ships (bundled and
 * minified with each screen's own vite config), the untouched package as the
 * reference, and a player that feeds a script through the same filters the
 * app puts in front of xterm (TerminalInstance.queueWrite).
 *
 * Parser failures are reported with their place: build, script, feed mode,
 * step and the escape sequence being parsed, instead of a bare time-out.
 */
import { mkdtempSync, promises as fsp, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, loadConfigFromFile } from 'vite';
import { Csi3JStripper } from '../web-client/src/lib/terminal/scrollbackGuard.js';
import { CursorGuard } from '../web-client/src/lib/terminal/cursorGuard.js';
import type { Script } from './terminalScripts.js';

const ROOT = resolve(import.meta.dirname, '../..');
const g = globalThis as Record<string, unknown>;
const hadWindow = 'window' in g;

/** The part of xterm's Terminal these checks use. */
export interface Term {
  cols: number;
  rows: number;
  options: { cursorBlink?: boolean };
  modes: object;
  onData(cb: (d: string) => void): void;
  onTitleChange(cb: (t: string) => void): void;
  write(data: string, done?: () => void): void;
  resize(cols: number, rows: number): void;
  buffer: { active: Buf };
}
export interface Buf {
  type: string;
  cursorX: number;
  cursorY: number;
  baseY: number;
  viewportY: number;
  length: number;
  getLine(y: number): Line | undefined;
}
export interface Line {
  isWrapped: boolean;
  length: number;
  translateToString(trim: boolean): string;
  getCell(x: number): Cell | undefined;
}
export interface Cell {
  getFgColorMode(): number;
  getBgColorMode(): number;
  getFgColor(): number;
  getBgColor(): number;
  isBold(): number;
  isItalic(): number;
  isDim(): number;
  isUnderline(): number;
  isBlink(): number;
  isInverse(): number;
  isInvisible(): number;
  isStrikethrough(): number;
  isOverline(): number;
}
export type TermCtor = new (o: object) => Term;

let dir = '';

/** Call before building; xterm's module looks at `window` while loading. */
export function setUpHarness(): void {
  dir = mkdtempSync(join(tmpdir(), 'aie-xterm-replay-'));
  if (!hadWindow) g['window'] = globalThis;
}
export async function tearDownHarness(): Promise<void> {
  if (!hadWindow) delete g['window'];
  await fsp.rm(dir, { recursive: true, force: true });
}

/** xterm as the screen (`web-client`) or remote web (`remote-client`) ships it:
 *  that build's own target and minify settings, nothing else. */
export async function shippedXterm(name: string): Promise<TermCtor> {
  const config = `src/${name}/vite.config.ts`;
  const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, resolve(ROOT, config));
  const own = loaded!.config.build ?? {};
  const entry = join(dir, `${name}-entry.mjs`);
  writeFileSync(entry, `export { Terminal } from ${JSON.stringify(resolve(ROOT, 'node_modules/@xterm/xterm/lib/xterm.mjs').replace(/\\/g, '/'))};\n`);
  const outDir = join(dir, name);
  await build({
    configFile: false,
    root: dir,
    logLevel: 'silent',
    build: {
      ...(own.target !== undefined ? { target: own.target } : {}),
      ...(own.minify !== undefined ? { minify: own.minify } : {}),
      outDir,
      // Not `lib`: vite keeps whitespace in es libs; the app's build is not one.
      rollupOptions: {
        input: entry,
        preserveEntrySignatures: 'strict',
        output: { format: 'es', entryFileNames: 'x.mjs' },
      },
    },
  });
  const mod = await import(/* @vite-ignore */ pathToFileURL(join(outDir, 'x.mjs')).href) as { Terminal: TermCtor };
  return mod.Terminal;
}

/** The package as published, loaded straight from node_modules (what the
 *  unit tests run). It is already minified upstream, but with xterm's own
 *  target, not the app's. */
export async function referenceXterm(): Promise<TermCtor> {
  const file = resolve(ROOT, 'node_modules/@xterm/xterm/lib/xterm.mjs');
  const mod = await import(/* @vite-ignore */ pathToFileURL(file).href) as { Terminal: TermCtor };
  return mod.Terminal;
}

// ─── feeding ─────────────────────────────────────────────────────────────

/** How a step's output is cut into writes. `seq` is only used to narrow a
 *  failure down to one escape sequence. */
export type FeedMode = 'whole' | 'chars' | 'split' | 'seq';
/** `raw`: straight into xterm. `guarded`: through Csi3JStripper and
 *  CursorGuard first, as TerminalInstance does. */
export type Pipe = 'raw' | 'guarded';

const TOKEN = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]|[^\x1b]+|\x1b/g;

/** Cut `data` into writes. `split` cuts inside escape sequences (after ESC,
 *  in the middle, before the last byte) and in the middle of text runs. */
export function chunksOf(data: string, mode: FeedMode): string[] {
  if (mode === 'whole') return [data];
  if (mode === 'chars') return Array.from(data);
  const out: string[] = [];
  for (const tok of data.match(TOKEN) ?? []) {
    if (mode === 'seq') { out.push(tok); continue; }
    const cps = Array.from(tok);
    const cuts = new Set<number>();
    if (tok.startsWith('\x1b')) {
      cuts.add(1);
      cuts.add(Math.floor(cps.length / 2));
      cuts.add(cps.length - 1);
    } else {
      cuts.add(Math.floor(cps.length / 2));
    }
    let from = 0;
    for (const c of [...cuts].sort((a, b) => a - b)) {
      if (c <= from || c >= cps.length) continue;
      out.push(cps.slice(from, c).join(''));
      from = c;
    }
    out.push(cps.slice(from).join(''));
  }
  return out;
}

export interface Played {
  term: Term;
  replies: string[];
  titles: string[];
}

class Failure extends Error {}

const show = (s: string): string => JSON.stringify(s);

/** Run `fn` with the process's uncaughtException listeners replaced by `on`
 *  (the test runner would report the parser's exception as a separate
 *  unhandled error on top of ours). */
async function withUncaught<T>(on: (e: unknown) => void, fn: () => Promise<T>): Promise<T> {
  const saved = process.listeners('uncaughtException');
  for (const l of saved) process.off('uncaughtException', l);
  process.on('uncaughtException', on);
  try {
    return await fn();
  } finally {
    process.off('uncaughtException', on);
    for (const l of saved) process.on('uncaughtException', l);
  }
}

/** Parser progress is checked after this long without any write finishing. */
const STALL_MS = 1500;

/** Where a failed run stopped. */
interface Stop {
  step: number;
  note: string;
  /** Position of the write inside its step (1-based) and the step's writes. */
  chunk: number;
  chunks: number;
  /** Characters of the step written before it. */
  offset: number;
  text: string;
  cause: string;
}

interface Pending {
  step: number;
  note: string;
  chunk: number;
  chunks: number;
  offset: number;
  text: string;
  done: boolean;
}

async function playOnce(Term: TermCtor, script: Script, mode: FeedMode, pipe: Pipe): Promise<Played | Stop> {
  const term = new Term({
    cols: script.cols,
    rows: script.rows,
    allowProposedApi: true,
    // Same as TerminalInstance on Windows.
    windowsPty: { backend: 'conpty', buildNumber: 26100 },
  });
  const replies: string[] = [];
  const titles: string[] = [];
  term.onData((d) => replies.push(d));
  term.onTitleChange((t) => titles.push(t));

  const strip = script.guards.strip3J ? new Csi3JStripper() : null;
  const guard = new CursorGuard({
    blinkAllowed: () => false,
    holdShow: script.guards.holdShow,
    // The hold-back timer never fires here: a tail is resolved by the next
    // chunk or by flush(), so the result does not depend on timing.
    emit: () => { /* unreachable */ },
    schedule: () => 0,
    cancel: () => { /* nothing to cancel */ },
  });
  const filter = (chunk: string): string => (pipe === 'raw' ? chunk : guard.push(strip ? strip.push(chunk) : chunk));

  let failure: unknown;
  let wake: (() => void) | null = null;
  const onError = (e: unknown): void => { failure ??= e; wake?.(); };

  return withUncaught(onError, async () => {
    // Writes are queued without waiting (a wait costs a timer tick, ~16 ms on
    // Windows); xterm calls them back in order, so the first one not called
    // back is where the parser stopped.
    let queued: Pending[] = [];
    const write = (item: Pending, filtered = true): void => {
      queued.push(item);
      const out = filtered ? filter(item.text) : item.text;
      if (out === '') item.done = true;
      else term.write(out, () => { item.done = true; wake?.(); });
    };
    /** Wait until everything queued is parsed; the Stop if it never is. */
    const settle = async (): Promise<Stop | null> => {
      for (;;) {
        if (failure !== undefined || queued.every((q) => q.done)) break;
        const progress = queued.filter((q) => q.done).length;
        await new Promise<void>((resolveWake) => {
          const timer = setTimeout(resolveWake, STALL_MS);
          wake = () => { clearTimeout(timer); resolveWake(); };
        });
        wake = null;
        if (failure === undefined && queued.filter((q) => q.done).length === progress) {
          failure = new Error(`no write finished for ${STALL_MS} ms and no exception: the parser stalled`);
        }
      }
      if (failure === undefined) { queued = []; return null; }
      const at = queued.find((q) => !q.done) ?? queued[0]!;
      return {
        step: at.step,
        note: at.note,
        chunk: at.chunk,
        chunks: at.chunks,
        offset: at.offset,
        text: at.text,
        cause: failure instanceof Error ? `${failure.name}: ${failure.message}` : String(failure),
      };
    };

    for (const [step, s] of script.steps.entries()) {
      if ('data' in s) {
        const chunks = chunksOf(s.data, mode);
        let offset = 0;
        chunks.forEach((text, i) => {
          write({ step, note: s.note, chunk: i + 1, chunks: chunks.length, offset, text, done: false });
          offset += text.length;
        });
      } else {
        // resize() is synchronous but writes are not: wait for the output
        // before it, or the feed modes would differ for no real reason.
        const stop = await settle();
        if (stop) return stop;
        term.resize(s.cols, s.rows);
      }
    }
    if (pipe === 'guarded') {
      const tail = guard.flush();
      if (tail) write({ step: script.steps.length, note: 'held cursor tail at the end', chunk: 1, chunks: 1, offset: 0, text: tail, done: false }, false);
    }
    const stop = await settle();
    return stop ?? { term, replies, titles };
  });
}

/** Play `script` into a fresh terminal. When the parser throws or stalls, the
 *  error says where: script, feed mode, step, the escape sequence. */
export async function play(Term: TermCtor, label: string, script: Script, mode: FeedMode, pipe: Pipe): Promise<Played> {
  const r = await playOnce(Term, script, mode, pipe);
  if (!('cause' in r)) return r;
  const where = (s: Stop): string =>
    `step ${s.step + 1} "${s.note}", write ${s.chunk} of ${s.chunks} (offset ${s.offset}): ${show(s.text)}`;
  let message = `${label}: script "${script.name}" (feed ${mode}, ${pipe}): xterm stopped at ${where(r)}\n  ${r.cause}`;
  if (mode !== 'seq') {
    const n = await playOnce(Term, script, 'seq', pipe);
    message += 'cause' in n
      ? `\n  narrowed to the sequence ${show(n.text)} (step ${n.step + 1} "${n.note}")`
      : '\n  (not reproduced when written one escape sequence at a time)';
  }
  throw new Failure(message);
}

// ─── what the screen shows ───────────────────────────────────────────────

export interface Snapshot {
  type: string;
  cursor: [number, number];
  baseY: number;
  title: string[];
  blink: boolean | undefined;
  cursorHidden: boolean | undefined;
  modes: string;
  replies: string[];
  /** Every line of the buffer (scrollback and screen), trailing blanks
   *  trimmed; a `↩` marks a line that continues the one above. */
  lines: string[];
  /** Per line: runs of cells with non-default colour or attributes. */
  attrs: string[];
  /** Per line: `col=uri` of OSC 8 links. */
  links: string[];
}

interface Internals {
  _core?: {
    coreService?: { isCursorHidden?: unknown };
    _oscLinkService?: { getLinkData(id: number): { uri: string } | undefined };
    buffer?: { lines?: { get(y: number): { _extendedAttrs?: Record<string, { urlId?: number } | undefined> } | undefined } };
  };
}

const ATTRS = ['isBold', 'isItalic', 'isDim', 'isUnderline', 'isBlink', 'isInverse', 'isInvisible', 'isStrikethrough', 'isOverline'] as const;

function cellKey(c: Cell): string {
  const flags = ATTRS.map((a, i) => (c[a]() ? 'bidublvso'[i] : '')).join('');
  const fg = c.getFgColorMode() ? `${c.getFgColorMode()}.${c.getFgColor()}` : '';
  const bg = c.getBgColorMode() ? `${c.getBgColorMode()}.${c.getBgColor()}` : '';
  return fg || bg || flags ? `fg${fg}/bg${bg}/${flags}` : '';
}

export function snapshot(p: Played): Snapshot {
  const { term } = p;
  const buf = term.buffer.active;
  const core = (term as unknown as Internals)._core;
  const hidden = core?.coreService?.isCursorHidden;
  const lines: string[] = [];
  const attrs: string[] = [];
  const links: string[] = [];
  for (let y = 0; y < buf.length; y++) {
    const line = buf.getLine(y)!;
    lines.push((line.isWrapped ? '↩' : '') + line.translateToString(true));
    const runs: string[] = [];
    let from = 0;
    let key = '';
    for (let x = 0; x <= line.length; x++) {
      const k = x < line.length ? cellKey(line.getCell(x)!) : '';
      if (k !== key) {
        if (key) runs.push(`${from}-${x - 1}:${key}`);
        from = x;
        key = k;
      }
    }
    attrs.push(runs.join(' '));
    const ext = core?.buffer?.lines?.get(y)?._extendedAttrs ?? {};
    const found: string[] = [];
    for (const [x, e] of Object.entries(ext)) {
      const uri = e?.urlId ? core?._oscLinkService?.getLinkData(e.urlId)?.uri : undefined;
      if (uri) found.push(`${x}=${uri}`);
    }
    links.push(found.join(' '));
  }
  return {
    type: buf.type,
    cursor: [buf.cursorX, buf.cursorY],
    baseY: buf.baseY,
    title: p.titles,
    blink: term.options.cursorBlink,
    cursorHidden: typeof hidden === 'boolean' ? hidden : undefined,
    modes: JSON.stringify(term.modes),
    replies: p.replies,
    lines,
    attrs,
    links,
  };
}

/** What differs between two snapshots, short enough to read in a test log. */
export function describeDiff(got: Snapshot, want: Snapshot): string {
  const out: string[] = [];
  for (const key of Object.keys(want) as Array<keyof Snapshot>) {
    const a = got[key];
    const b = want[key];
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    if (Array.isArray(a) && Array.isArray(b) && key !== 'replies' && key !== 'title') {
      const n = Math.max(a.length, b.length);
      let shown = 0;
      for (let i = 0; i < n && shown < 6; i++) {
        if (a[i] === b[i]) continue;
        out.push(`  ${key}[${i}]: got ${JSON.stringify(a[i])}, want ${JSON.stringify(b[i])}`);
        shown++;
      }
    } else {
      out.push(`  ${key}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
    }
  }
  return out.join('\n');
}
