import {
  closeSync, fstatSync, mkdirSync, openSync, readdirSync,
  readSync, statSync, writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { EventKind, SessionEvent } from '../types/session.js';

/** Chunk size for streamed line reads. Large enough to amortize syscall cost,
 *  small enough that one in-flight chunk in RAM is cheap. */
const READ_CHUNK_BYTES = 256 * 1024;

export interface OpenOptions {
  /** Rotate when the active file grows beyond this many bytes. Default 100 MB. */
  rotateBytes?: number;
  /** How many times to attempt opening a transiently-locked folder. Default 5. */
  openRetries?: number;
  /** Backoff between open attempts, in ms. Default 40. */
  openRetryDelayMs?: number;
}

/** Blocking sleep for the open() retry loop. EventLog.open is synchronous
 *  (callers depend on the returned handle immediately) and the delays are tiny
 *  (≤40ms × a few), so a short busy-wait is acceptable here. */
function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* spin */ }
}

export interface WriteInput {
  ts: number;
  kind: EventKind;
  payload: Record<string, unknown>;
}

const DEFAULT_ROTATE = 100 * 1024 * 1024;
/** After a write that failed twice, how long the disk is left alone. */
const RETRY_AFTER_MS = 2_000;

const LOG_FILE = /^events(-(\d+))?\.ndjson$/;
const fileIndex = (name: string): number => Number(LOG_FILE.exec(name)?.[2] ?? 1);

/**
 * The last events of a session's log, reading at most `maxBytes` from the
 * end of its newest file(s) — for a closed tab's last screen. Unlike
 * EventLog.open it neither scans the whole log nor creates the folder: a
 * missing or unreadable folder (log retention, a drive gone) gives nothing.
 * `complete` = the window reached the start of the log.
 */
export function readLogTail(dir: string, maxBytes: number): { events: SessionEvent[]; complete: boolean } {
  let names: string[];
  try { names = readdirSync(dir).filter((f) => LOG_FILE.test(f)); } catch { return { events: [], complete: true }; }
  names.sort((a, b) => fileIndex(b) - fileIndex(a)); // newest first
  const parts: string[] = [];
  let left = maxBytes;
  let complete = true;
  for (const name of names) {
    if (left <= 0) { complete = false; break; }
    let fd: number;
    try { fd = openSync(join(dir, name), 'r'); } catch { continue; }
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, left);
      const buf = Buffer.allocUnsafe(len);
      const got = readSync(fd, buf, 0, len, size - len);
      let text = buf.subarray(0, got).toString('utf8');
      if (len < size) {
        // The window starts inside a line: drop it (also any split character).
        complete = false;
        text = text.slice(text.indexOf('\n') + 1);
      }
      parts.unshift(text);
      left -= len;
    } finally {
      closeSync(fd);
    }
  }
  const events: SessionEvent[] = [];
  for (const part of parts) {
    for (const line of part.split('\n')) {
      if (!line) continue;
      try { events.push(JSON.parse(line) as SessionEvent); } catch { /* a line mid-write */ }
    }
  }
  return { events, complete };
}

/** Whether the file's last byte is a newline. Unreadable counts as no: the
 *  next line then starts with one, and a blank line is skipped on reading,
 *  while a line glued onto a cut-off one is lost with it. */
function endsWithNewline(path: string, size: number): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const b = Buffer.alloc(1);
    return readSync(fd, b, 0, 1, size - 1) === 1 && b[0] === 0x0a;
  } catch {
    return false;
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* ignore */ }
  }
}

export class EventLog {
  private fd: number | null = null;
  private activeIndex = 1;
  private nextSeq = 1;
  private bytesInActive = 0;
  /** The active file ends in a line cut short (a write that failed partway,
   *  or a crash): the next line starts on a fresh one instead of gluing onto
   *  it, which made the reader drop both. */
  private lineOpen = false;
  private failure: { error: Error; at: number } | null = null;

  private constructor(
    private readonly dir: string,
    private readonly rotateBytes: number,
  ) {}

  static open(root: string, sessionId: string, opts: OpenOptions = {}): EventLog {
    const dir = join(root, sessionId);
    // Short retry: a locked session folder is usually transient (AV scan, a
    // Windows indexer / cloud-sync touching events.ndjson, a just-released
    // handle). Retrying a few times with a tiny backoff clears the common
    // cases without hanging startup; a persistently locked folder still
    // throws (the caller — SessionManager.create — opens BEFORE the DB row,
    // so this failing means no zombie session is created).
    const attempts = opts.openRetries ?? 5;
    const delayMs = opts.openRetryDelayMs ?? 40;
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        mkdirSync(dir, { recursive: true });
        const log = new EventLog(dir, opts.rotateBytes ?? DEFAULT_ROTATE);
        log.bootstrap();
        return log;
      } catch (err) {
        lastErr = err;
        if (i < attempts - 1) sleepSync(delayMs);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  /** Highest `seq` written so far (0 if none). Exposed for restore planners. */
  get lastSeq(): number {
    return this.nextSeq - 1;
  }

  write(input: WriteInput): SessionEvent {
    const r = this.tryWrite(input);
    if (r.error) throw r.error;
    return r.event;
  }

  /** Like write(), but a failed disk write (full disk, dropped drive) is
   *  returned instead of thrown. The event keeps its seq either way, so a live
   *  screen still shows it in order; only the copy on disk is missing.
   *
   *  A failure is tried once more on a freshly opened file: after a drive
   *  drops out and comes back, the old handle never works again. While both
   *  fail, the disk is left alone for a moment at a time — output comes every
   *  few ms and this runs on the app's main thread. */
  tryWrite(input: WriteInput): { event: SessionEvent; error: Error | null } {
    const event: SessionEvent = {
      seq: this.nextSeq++,
      ts: input.ts,
      kind: input.kind,
      payload: input.payload,
    };
    if (this.failure && Math.abs(Date.now() - this.failure.at) < RETRY_AFTER_MS) {
      return { event, error: this.failure.error };
    }
    const line = Buffer.from(JSON.stringify(event) + '\n', 'utf8');
    try {
      try {
        this.append(line);
      } catch {
        this.dropHandle();
        mkdirSync(this.dir, { recursive: true });
        this.append(line);
      }
      this.failure = null;
      return { event, error: null };
    } catch (err) {
      this.dropHandle();
      const error = err instanceof Error ? err : new Error(String(err));
      this.failure = { error, at: Date.now() };
      return { event, error };
    }
  }

  private append(line: Buffer): void {
    let buf = line;
    if (this.fd !== null && this.bytesInActive + buf.length > this.rotateBytes) this.rotate();
    if (this.fd === null) this.openActive();
    if (this.lineOpen) buf = Buffer.concat([Buffer.from('\n'), buf]);
    // writeSync may write less than asked (it reports how much); a line
    // cut short would end the readable log there. (Reopening the file finds
    // out that it ends mid-line, see openActive.)
    for (let off = 0; off < buf.length;) {
      const n = writeSync(this.fd!, buf, off, buf.length - off);
      if (n <= 0) throw new Error(`log write made no progress (${off}/${buf.length} bytes)`);
      off += n;
      this.bytesInActive += n;
    }
    this.lineOpen = false;
  }

  private dropHandle(): void {
    if (this.fd === null) return;
    const fd = this.fd;
    this.fd = null;
    try { closeSync(fd); } catch { /* the drive may be gone */ }
  }

  close(): void {
    if (this.fd !== null) {
      closeSync(this.fd);
      this.fd = null;
    }
  }

  *readFrom(fromSeq: number): IterableIterator<SessionEvent> {
    const indices = this.allIndicesSorted();
    for (const idx of indices) {
      yield* this.streamFile(this.pathFor(idx), fromSeq);
    }
  }

  tailOutput(maxBytes: number): string {
    // Keep a rolling buffer rather than concatenating every output event into
    // memory — for a multi-MB session the previous version would balloon to
    // the entire output, then slice at the end. Now we trim periodically and
    // memory stays bounded by ~2 × maxBytes.
    let acc = '';
    const trimThreshold = Math.max(maxBytes * 2, 4096);
    for (const ev of this.readFrom(1)) {
      if (ev.kind !== 'output') continue;
      const data = ev.payload['data'];
      if (typeof data !== 'string') continue;
      acc += data;
      if (acc.length > trimThreshold) {
        acc = acc.slice(acc.length - maxBytes);
      }
    }
    if (acc.length <= maxBytes) return acc;
    return acc.slice(acc.length - maxBytes);
  }

  /**
   * Streamed line reader for one NDJSON file. Reads in fixed-size chunks via
   * fs.readSync, decodes UTF-8 with a StringDecoder so multi-byte chars that
   * straddle a chunk boundary survive, and yields one parsed event per line.
   *
   * The previous implementation called readFileSync on each rotated file —
   * for a 100MB file that loaded the entire file into memory before parsing
   * any line, and with multiple simultaneous attaches the resident set
   * spiked to N × file-size. This version keeps memory bounded to roughly
   * one chunk (256KB) plus the longest single line.
   */
  private *streamFile(path: string, fromSeq: number): IterableIterator<SessionEvent> {
    let fd: number;
    try {
      fd = openSync(path, 'r');
    } catch {
      // Rotated file vanished between allIndicesSorted() and now — skip.
      return;
    }
    try {
      const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      const decoder = new StringDecoder('utf8');
      let leftover = '';
      while (true) {
        const bytesRead = readSync(fd, buf, 0, READ_CHUNK_BYTES, null);
        if (bytesRead === 0) break;
        leftover += decoder.write(buf.subarray(0, bytesRead));
        // Emit every complete line in the accumulated buffer.
        let nl = leftover.indexOf('\n');
        while (nl >= 0) {
          const line = leftover.slice(0, nl);
          leftover = leftover.slice(nl + 1);
          if (line) {
            let event: SessionEvent;
            try { event = JSON.parse(line) as SessionEvent; }
            catch { nl = leftover.indexOf('\n'); continue; }
            if (event.seq >= fromSeq) yield event;
          }
          nl = leftover.indexOf('\n');
        }
      }
      // Tail without trailing newline (last event mid-write, or no rotation).
      leftover += decoder.end();
      if (leftover) {
        try {
          const event = JSON.parse(leftover) as SessionEvent;
          if (event.seq >= fromSeq) yield event;
        } catch { /* corrupt trailing line */ }
      }
    } finally {
      closeSync(fd);
    }
  }

  private allIndicesSorted(): number[] {
    const files = readdirSync(this.dir).filter((f) => /^events(-\d+)?\.ndjson$/.test(f));
    return files.map((f) => this.indexOfFile(f)).sort((a, b) => a - b);
  }

  private bootstrap(): void {
    const indices = this.allIndicesSorted();
    if (indices.length === 0) return;

    this.activeIndex = indices[indices.length - 1]!;

    // scan active file for current size + max seq
    const activePath = this.pathFor(this.activeIndex);
    const stat = statSync(activePath);
    this.bytesInActive = stat.size;
    // Walk all files in order to find max seq via the same streamed reader,
    // so even multi-100MB rotated histories don't briefly double resident
    // memory at daemon startup.
    for (const idx of indices) {
      for (const ev of this.streamFile(this.pathFor(idx), 0)) {
        if (ev.seq >= this.nextSeq) this.nextSeq = ev.seq + 1;
      }
    }
  }

  private rotate(): void {
    if (this.fd !== null) {
      closeSync(this.fd);
      this.fd = null;
    }
    this.activeIndex += 1;
    this.bytesInActive = 0;
    this.lineOpen = false;
  }

  private openActive(): void {
    const path = this.pathFor(this.activeIndex);
    this.fd = openSync(path, 'a');
    this.bytesInActive = statSync(path).size;
    this.lineOpen = this.bytesInActive > 0 && !endsWithNewline(path, this.bytesInActive);
  }

  private pathFor(idx: number): string {
    return join(this.dir, idx === 1 ? 'events.ndjson' : `events-${idx}.ndjson`);
  }

  private indexOfFile(name: string): number {
    if (name === 'events.ndjson') return 1;
    const match = /^events-(\d+)\.ndjson$/.exec(name);
    return match ? Number(match[1]) : 1;
  }
}
