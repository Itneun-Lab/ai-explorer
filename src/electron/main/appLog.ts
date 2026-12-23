import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { format } from 'node:util';

/**
 * The packaged app has no console, so what the daemon prints — data folder
 * unreachable/reachable again, sessions ended, log retention, start-up and
 * quit — used to vanish. This keeps it in daemon.log next to config.json
 * (%APPDATA%\ai-explorer, on C: even when the data folder's drive drops
 * out). It holds two files at most: daemon.log and the previous
 * daemon.1.log. Logging is best-effort: a failed write is dropped and never
 * reaches the code that printed.
 */

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

export interface LogSink {
  write(level: LogLevel, text: string): void;
}

export interface LogFs {
  mkdir(dir: string): void;
  /** Bytes in the file; throws when it doesn't exist. */
  size(path: string): number;
  append(path: string, text: string): void;
  /** Replaces `to` if it exists. */
  rename(from: string, to: string): void;
}

const realFs: LogFs = {
  mkdir: (dir) => { mkdirSync(dir, { recursive: true }); },
  size: (path) => statSync(path).size,
  append: (path, text) => { appendFileSync(path, text, 'utf8'); },
  rename: (from, to) => { renameSync(from, to); },
};

/** Per file: weeks of the daemon's usual few lines an hour. */
export const APP_LOG_MAX_BYTES = 2 * 1024 * 1024;
/** One message past this (a giant object dump) is cut. */
export const APP_LOG_MAX_LINE_CHARS = 16 * 1024;

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

function stamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

export function createLogFile(path: string, opts: {
  fs?: LogFs;
  now?: () => Date;
  maxBytes?: number;
  maxLineChars?: number;
} = {}): LogSink {
  const fs = opts.fs ?? realFs;
  const now = opts.now ?? (() => new Date());
  const maxBytes = opts.maxBytes ?? APP_LOG_MAX_BYTES;
  const maxLineChars = opts.maxLineChars ?? APP_LOG_MAX_LINE_CHARS;
  const previous = path.replace(/(\.log)?$/i, '.1.log');
  let size: number | null = null;

  return {
    write(level, text) {
      try {
        if (text.length > maxLineChars) {
          text = `${text.slice(0, maxLineChars)} …(${text.length - maxLineChars} chars cut)`;
        }
        const [first, ...rest] = text.replace(/[\r\n]+$/, '').split(/\r?\n/);
        const line = `${stamp(now())} ${level.padEnd(5)} ${first ?? ''}${rest.map((l) => `\n    ${l}`).join('')}\n`;
        const bytes = Buffer.byteLength(line, 'utf8');
        if (size === null) {
          try { size = fs.size(path); } catch { size = 0; }
        }
        if (size > 0 && size + bytes > maxBytes) {
          // A rename that fails (file held open elsewhere) is retried only
          // after another full file, so a stuck log grows but never spins.
          try { fs.rename(path, previous); } catch { /* keep appending */ }
          size = 0;
        }
        fs.append(path, line);
        size += bytes;
      } catch { /* logging is best-effort */ }
    },
  };
}

type ConsoleLike = Pick<Console, 'log' | 'info' | 'warn' | 'error'>;

const LEVELS: ReadonlyArray<[keyof ConsoleLike, LogLevel]> = [
  ['log', 'INFO'], ['info', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR'],
];

/** Make `target`'s methods also send each message, formatted the way the
 *  console prints it, to `sink`. Returns a function that undoes it. */
export function teeConsole(target: ConsoleLike, sink: LogSink): () => void {
  const originals = LEVELS.map(([name]) => [name, target[name]] as const);
  let inside = false;
  for (const [name, level] of LEVELS) {
    const original = target[name];
    target[name] = (...args: unknown[]): void => {
      original.apply(target, args);
      if (inside) return;
      inside = true;
      try { sink.write(level, format(...args)); } catch { /* never break the caller */ } finally { inside = false; }
    };
  }
  return () => { for (const [name, fn] of originals) target[name] = fn; };
}

/** Start keeping the app's console in `<root>\daemon.log`. */
export function installAppLog(root: string): void {
  try { realFs.mkdir(root); } catch { /* the first write fails quietly too */ }
  teeConsole(console, createLogFile(join(root, 'daemon.log')));
}
