import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Hand-off of external launches (explorer 우클릭 "AI Explorer로 열기",
 * shortcuts, the installer's `--quit`) to an instance running as admin
 * (설정 › 관리자 권한으로 실행).
 *
 * Electron's single-instance channel is a window message, and Windows UIPI
 * drops messages from a normal-integrity process to an elevated one: the
 * second copy sees the lock taken, but the running app never gets its
 * `second-instance` event. Before this relay the second copy relaunched
 * itself through UAC just to deliver the arguments — a UAC prompt on every
 * external launch. Now it drops a small request file instead, which the
 * elevated instance watches for.
 *
 * Only parsed fields cross over (never raw argv), and requests expire fast,
 * so a leftover `--quit` can't close a later run of the app.
 */

export interface RelayRequest {
  cwd: string | null;
  tool: string | null;
  quit: boolean;
  /** Epoch ms when the request was written. */
  ts: number;
}

/** Requests older than this are dropped unread. */
export const RELAY_MAX_AGE_MS = 10_000;

export function relayDir(root: string): string {
  return join(root, 'launch-relay');
}

export function writeRelayRequest(
  dir: string, req: Omit<RelayRequest, 'ts'>, now = Date.now(),
): void {
  mkdirSync(dir, { recursive: true });
  const name = `${now}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const tmp = join(dir, `${name}.tmp`);
  writeFileSync(tmp, JSON.stringify({ cwd: req.cwd, tool: req.tool, quit: req.quit, ts: now }));
  // Rename so the watcher never reads a half-written file.
  renameSync(tmp, join(dir, `${name}.json`));
}

/** Validates one request file's text; null when malformed or expired. */
export function parseRelayRequest(text: string, now = Date.now()): RelayRequest | null {
  let v: unknown;
  try { v = JSON.parse(text); } catch { return null; }
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  const str = (x: unknown): string | null | undefined =>
    x === null ? null : typeof x === 'string' && x.length > 0 && x.length < 4096 ? x : undefined;
  const cwd = str(o['cwd']);
  const tool = str(o['tool']);
  const ts = o['ts'];
  if (cwd === undefined || tool === undefined || typeof o['quit'] !== 'boolean') return null;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return null;
  // Allow a little clock skew forward, nothing stale.
  if (ts < now - RELAY_MAX_AGE_MS || ts > now + 2_000) return null;
  return { cwd, tool, quit: o['quit'], ts };
}

/** Reads and deletes every request in `dir`; returns the valid, fresh ones
 *  oldest first. Leftover temp files older than the max age are removed. */
export function drainRelay(dir: string, now = Date.now()): RelayRequest[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const out: RelayRequest[] = [];
  for (const name of names) {
    const file = join(dir, name);
    if (name.endsWith('.tmp')) {
      const ts = Number(name.split('-')[0]);
      if (Number.isFinite(ts) && ts < now - RELAY_MAX_AGE_MS) { try { unlinkSync(file); } catch { /* gone */ } }
      continue;
    }
    if (!name.endsWith('.json')) continue;
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    try { unlinkSync(file); } catch { /* another reader took it */ continue; }
    const req = parseRelayRequest(text, now);
    if (req) out.push(req);
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/**
 * Watches `dir` and calls `onRequest` for each fresh request. Anything
 * already there (expired leftovers) is drained first. A slow poll backs up
 * fs.watch, which can miss events. Returns a stop function.
 */
export function watchRelay(dir: string, onRequest: (req: RelayRequest) => void): () => void {
  try { mkdirSync(dir, { recursive: true }); } catch { /* reported by the drain */ }
  const drain = (): void => {
    for (const req of drainRelay(dir)) {
      try { onRequest(req); } catch (err) { console.error('[launch-relay] handler failed:', err); }
    }
  };
  drain();
  let watcher: ReturnType<typeof watch> | null = null;
  try {
    watcher = watch(dir, () => drain());
    watcher.on('error', () => { /* the poll keeps working */ });
  } catch { /* poll only */ }
  const timer = setInterval(drain, 1_500);
  timer.unref();
  return () => {
    clearInterval(timer);
    watcher?.close();
  };
}
