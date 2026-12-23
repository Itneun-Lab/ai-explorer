/**
 * The named pipe the CLIs' signals arrive on (docs/superpowers/specs/
 * 2026-12-15-cli-signals-design.md). aie-signal.exe, started by claude's
 * hooks, codex's notify and agy's title command, writes one JSON line per
 * signal: `{"tab","cli","ev","t","data"}`. The hub splits the lines, drops
 * what is not ours (a tab it doesn't know, a CLI that isn't the tab's, a bad
 * line) and hands the rest to its listeners. It also remembers which tabs
 * have ever signalled: a tab without a mark is judged the old way (screen
 * text, file times) in every other part of the daemon.
 *
 * The pipe name carries a random value per run, handed to each tab in
 * AIE_SIGNAL_PIPE. Another process of the same user could still write to it;
 * the worst it can do is a wrong mark on a tab (accepted in the design).
 */
import { randomBytes } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';

export type SignalCli = 'claude' | 'codex' | 'agy';
export const SIGNAL_CLIS: readonly string[] = ['claude', 'codex', 'agy'];

export interface CliSignal {
  tab: string;
  cli: SignalCli;
  /** claude: the hook event; codex: `notify`; agy: `title`. */
  ev: string;
  /** When aie-signal.exe made the line (epoch ms). */
  t: number;
  /** The CLI's JSON (an object), or its text when it was not an object. */
  data: Record<string, unknown> | string | null;
}

/** Longest line kept; a longer one is skipped to its end. The program itself
 *  keeps its data under 1 MB. */
export const LINE_MAX = 2 * 1024 * 1024;

export interface SignalHubDeps {
  /** The tool a live tab runs (`claude`, `codex`, `agy`), or null for a tab
   *  the daemon doesn't have (SessionManager.toolOf). */
  toolOf: (tab: string) => string | null;
  /** Pipe name (tests); default: random per run. */
  pipeName?: string;
  /** Every accepted signal, as a JSON line with the time it arrived (a
   *  developer's trace, AIE_SIGNAL_TRACE in app.ts). */
  trace?: (line: string) => void;
}

export function randomPipeName(): string {
  return `\\\\.\\pipe\\ai-explorer-signal-${process.pid}-${randomBytes(8).toString('hex')}`;
}

/** Splits a byte stream into lines; the part after the last newline waits for
 *  more, and a line over LINE_MAX is thrown away whole. */
export class LineSplitter {
  private rest = '';
  private skipping = false;

  push(chunk: string): string[] {
    const out: string[] = [];
    let text = this.rest + chunk;
    this.rest = '';
    for (;;) {
      const nl = text.indexOf('\n');
      if (nl < 0) break;
      const line = text.slice(0, nl);
      text = text.slice(nl + 1);
      if (this.skipping) this.skipping = false;
      else if (line.length <= LINE_MAX) out.push(line);
    }
    if (this.skipping) return out;
    if (text.length > LINE_MAX) this.skipping = true;
    else this.rest = text;
    return out;
  }
}

/** One line to a signal, or null when it isn't one. */
export function parseSignalLine(line: string): CliSignal | null {
  const s = line.trim();
  if (s === '' || s[0] !== '{') return null;
  let o: unknown;
  try { o = JSON.parse(s); } catch { return null; }
  if (typeof o !== 'object' || o === null) return null;
  const r = o as Record<string, unknown>;
  if (typeof r['tab'] !== 'string' || r['tab'] === '') return null;
  if (typeof r['cli'] !== 'string' || !SIGNAL_CLIS.includes(r['cli'])) return null;
  if (typeof r['ev'] !== 'string' || r['ev'] === '') return null;
  const d = r['data'];
  const data = typeof d === 'string' ? d
    : typeof d === 'object' && d !== null && !Array.isArray(d) ? d as Record<string, unknown> : null;
  return {
    tab: r['tab'],
    cli: r['cli'] as SignalCli,
    ev: r['ev'],
    t: typeof r['t'] === 'number' && Number.isFinite(r['t']) ? r['t'] : Date.now(),
    data,
  };
}

/** codex runs a second, short turn of its own to name a conversation (measured
 *  0.177: its `notify` comes with another thread-id, a prompt that starts
 *  "Generate a concise, single-line task title", and `{"title":…}` as the
 *  answer). It is not the tab's conversation and not its turn. */
export function isCodexHelperTurn(data: CliSignal['data']): boolean {
  if (typeof data !== 'object' || data === null) return false;
  const msgs = data['input-messages'];
  if (Array.isArray(msgs) && msgs.some((m) => typeof m === 'string' && m.startsWith('Generate a concise, single-line task title'))) {
    return true;
  }
  const last = data['last-assistant-message'];
  if (typeof last === 'string' && last.startsWith('{"title":')) {
    try {
      const o = JSON.parse(last) as unknown;
      return typeof o === 'object' && o !== null && Object.keys(o).length === 1;
    } catch { /* not JSON: a real answer */ }
  }
  return false;
}

export class SignalHub {
  private server: Server | null = null;
  private name: string | null = null;
  private readonly listeners = new Set<(s: CliSignal) => void>();
  private readonly seenTabs = new Set<string>();

  constructor(private readonly deps: SignalHubDeps) {}

  /** The pipe's name once listening, else null. */
  get pipePath(): string | null {
    return this.name;
  }

  /** Opens the pipe. Resolves with its name, or null when it could not be
   *  opened (the signals are then simply off). */
  start(): Promise<string | null> {
    if (this.server) return Promise.resolve(this.name);
    const name = this.deps.pipeName ?? randomPipeName();
    return new Promise((resolve) => {
      const srv = createServer((sock) => this.accept(sock));
      srv.once('error', (err) => {
        console.error(`[SignalHub] could not open ${name}: ${(err as Error).message}`);
        resolve(null);
      });
      srv.listen(name, () => {
        srv.removeAllListeners('error');
        srv.on('error', (err) => console.error('[SignalHub] server error:', (err as Error).message));
        this.server = srv;
        this.name = name;
        srv.unref();
        resolve(name);
      });
    });
  }

  stop(): void {
    const srv = this.server;
    this.server = null;
    this.name = null;
    this.seenTabs.clear();
    if (srv) srv.close();
  }

  onSignal(cb: (s: CliSignal) => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  /** The tab has sent a signal (that the daemon took) since it started, or
   *  since `forget`. */
  seen(tab: string): boolean {
    return this.seenTabs.has(tab);
  }

  /** The tab ended, or its CLI did: its mark goes. */
  forget(tab: string): void {
    this.seenTabs.delete(tab);
  }

  /** One decoded line (also the tests' way in). */
  acceptLine(line: string): CliSignal | null {
    const sig = parseSignalLine(line);
    if (!sig) return null;
    if (this.deps.toolOf(sig.tab) !== sig.cli) return null;
    this.seenTabs.add(sig.tab);
    if (this.deps.trace) {
      try { this.deps.trace(JSON.stringify({ recv: Date.now(), ...sig }) + '\n'); } catch { /* a trace only */ }
    }
    for (const cb of this.listeners) {
      try { cb(sig); } catch (err) { console.error('[SignalHub] listener threw:', err); }
    }
    return sig;
  }

  private accept(sock: Socket): void {
    const split = new LineSplitter();
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      for (const line of split.push(chunk)) this.acceptLine(line);
    });
    // A line cut short by the connection ending was never finished: dropped.
    sock.on('error', () => { /* the sender went away */ });
  }
}
