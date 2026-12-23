/**
 * The tab-schedule skill's way in (docs/superpowers/specs/2026-12-07-tab-schedule-design.md):
 * the skill's script, run by the CLI inside a tab, drops `<stem>.req.json`
 * (written as .tmp, then renamed) into AIE_REQUEST_DIR; the daemon answers
 * with `<stem>.reply.json`. No port is opened. A request must carry the tab's
 * id and the nonce that tab was started with (SessionManager.tabNonceMatches),
 * and can only see and change that tab's own schedules.
 *
 * Replies are ASCII (\uXXXX escapes): the script prints them as they are, and
 * the console's code page can't garble them.
 */
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPLY_MAX_AGE_MS, REQUEST_MAX_AGE_MS, REQUEST_MAX_BYTES } from './constants.js';
import type { RunRow } from './ScheduleStore.js';
import type { ScheduleService, ScheduleView } from './ScheduleService.js';

export type TabOp = 'add' | 'list' | 'runs' | 'enable' | 'disable' | 'run-now' | 'remove';
const OPS: ReadonlySet<string> = new Set(['add', 'list', 'runs', 'enable', 'disable', 'run-now', 'remove']);

export interface TabRequest {
  ts: number;
  tabId: string;
  nonce: string;
  op: TabOp;
  name?: string;
  prompt?: string;
  daily?: string;
  days?: string[];
  at?: string;
  id?: string;
  limit?: number;
}

export interface TabRequestDeps {
  tabNonceMatches: (tabId: string, nonce: string) => boolean;
  service: Pick<ScheduleService, 'add' | 'list' | 'runs' | 'setEnabled' | 'runNow' | 'remove'>;
}

const REQ = '.req.json';
const REPLY = '.reply.json';

/** Validates a request file's text (BOM allowed); null when malformed or not fresh. */
export function parseTabRequest(text: string, now: number): TabRequest | null {
  let v: unknown;
  try { v = JSON.parse(text.replace(/^﻿/, '')); } catch { return null; }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const str = (k: string, max: number): string | undefined => {
    const x = o[k];
    return typeof x === 'string' && x.length <= max ? x : undefined;
  };
  const ts = o['ts'];
  const tabId = str('tabId', 200);
  const nonce = str('nonce', 200);
  const op = str('op', 20);
  if (o['v'] !== 1 || typeof ts !== 'number' || !Number.isFinite(ts)) return null;
  if (Math.abs(now - ts) > REQUEST_MAX_AGE_MS) return null;
  if (!tabId || !nonce || !op || !OPS.has(op)) return null;
  const req: TabRequest = { ts, tabId, nonce, op: op as TabOp };
  for (const k of ['name', 'prompt', 'daily', 'at', 'id'] as const) {
    const x = str(k, REQUEST_MAX_BYTES);
    if (x !== undefined) req[k] = x;
  }
  // Days given but unreadable is refused, not dropped (dropped = every day).
  const days = o['days'];
  if (days !== undefined && days !== null) {
    if (!Array.isArray(days) || days.length > 14 || !days.every((d) => typeof d === 'string' && d.length <= 10)) return null;
    req.days = days as string[];
  }
  if (typeof o['limit'] === 'number' && Number.isFinite(o['limit'])) req.limit = o['limit'];
  return req;
}

const pad = (n: number) => String(n).padStart(2, '0');
/** 'YYYY-MM-DD HH:MM' in this PC's time (what the CLI tells the user). */
export function localText(ms: number | null): string | null {
  if (ms === null) return null;
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function scheduleOut(s: ScheduleView): Record<string, unknown> {
  const mask = s.when.kind === 'daily' ? s.when.days : null;
  return {
    id: s.id,
    name: s.name,
    kind: s.when.kind,
    time: s.when.kind === 'daily' ? s.when.timeHm : null,
    days: mask === null ? null : DAY_NAMES.filter((_d, i) => (mask & (1 << i)) !== 0),
    at: s.when.kind === 'once' ? localText(s.when.onceAt) : null,
    enabled: s.enabled,
    nextLocal: localText(s.nextAt),
    target: s.target,
    running: s.running,
    lastRun: s.lastRun ? runOut(s.lastRun) : null,
    prompt: s.prompt,
  };
}

function runOut(r: RunRow): Record<string, unknown> {
  return {
    schedule: r.scheduleName,
    scheduleId: r.scheduleId,
    slotLocal: localText(r.slotAt),
    manual: r.manual,
    outcome: r.outcome,
    reason: r.reason,
    deliveredLocal: localText(r.deliveredAt),
    workState: r.workState,
    workEndLocal: localText(r.workEndAt),
  };
}

/** The reply object for one request. */
export function handleTabRequest(req: TabRequest, deps: TabRequestDeps): Record<string, unknown> {
  if (!deps.tabNonceMatches(req.tabId, req.nonce)) {
    return { ok: false, error: 'bad-token', message: '이 탭의 요청이 아닙니다. 앱을 업데이트했다면 이 탭을 다시 열어 주세요.' };
  }
  const svc = deps.service;
  const tab = req.tabId;
  const needId = (): string | null => (req.id && req.id.length > 0 ? req.id : null);
  switch (req.op) {
    case 'list':
      return { ok: true, schedules: svc.list(tab).map(scheduleOut) };
    case 'runs': {
      const limit = Math.min(100, Math.max(1, Math.floor(req.limit ?? 20)));
      return { ok: true, runs: svc.runs(limit, tab).map(runOut) };
    }
    case 'add': {
      const input: Parameters<ScheduleService['add']>[0] = { name: req.name ?? '', prompt: req.prompt ?? '' };
      if (req.daily !== undefined) input.daily = req.daily;
      if (req.days !== undefined) input.days = req.days;
      if (req.at !== undefined) input.at = req.at;
      const r = svc.add(input, tab);
      return r.ok ? { ok: true, existed: r.existed, schedule: scheduleOut(r.schedule) } : r;
    }
    case 'enable':
    case 'disable': {
      const id = needId();
      if (!id) return { ok: false, error: 'bad-request', message: '-Id가 필요합니다.' };
      const r = svc.setEnabled(id, req.op === 'enable', tab);
      return r.ok ? { ok: true, schedule: scheduleOut(r.schedule) } : r;
    }
    case 'run-now':
    case 'remove': {
      const id = needId();
      if (!id) return { ok: false, error: 'bad-request', message: '-Id가 필요합니다.' };
      return req.op === 'remove' ? svc.remove(id, tab) : svc.runNow(id, tab);
    }
  }
}

/** JSON with every non-ASCII character as \uXXXX. */
export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** The reply goes through a new file (exclusive create: an existing name, a
 *  link planted there included, is never written through), then is renamed
 *  into place (a rename replaces a link, it doesn't follow it). */
function writeReply(dir: string, stem: string, value: unknown): void {
  const tmp = join(dir, `${stem}.${randomBytes(6).toString('hex')}.reply.tmp`);
  writeFileSync(tmp, asciiJson(value), { flag: 'wx' });
  try {
    renameSync(tmp, join(dir, `${stem}${REPLY}`));
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw err;
  }
}

/** The folder itself must be a plain folder: the app may run as
 *  administrator while the folder stays writable by the user's other
 *  programs, which could swap it for a link to somewhere else. */
function plainDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Answers every request in `dir` and clears out stale files. */
export function drainTabRequests(dir: string, deps: TabRequestDeps, now = Date.now()): number {
  if (!plainDir(dir)) return 0;
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  let answered = 0;
  for (const name of names) {
    const file = join(dir, name);
    if (name.endsWith(REQ)) {
      const stem = name.slice(0, -REQ.length);
      let size = 0;
      let mtime = 0;
      try {
        const st = lstatSync(file); // a link is not followed
        if (!st.isFile()) { unlinkSync(file); continue; }
        size = st.size; mtime = st.mtimeMs;
      } catch { continue; }
      if (now - mtime > REQUEST_MAX_AGE_MS) { try { unlinkSync(file); } catch { /* gone */ } continue; }
      let reply: Record<string, unknown>;
      if (size > REQUEST_MAX_BYTES) {
        try { unlinkSync(file); } catch { continue; }
        reply = { ok: false, error: 'bad-request', message: '요청이 너무 큽니다.' };
      } else {
        let text: string;
        try { text = readFileSync(file, 'utf8'); } catch { continue; }
        try { unlinkSync(file); } catch { continue; } // another reader took it
        const req = parseTabRequest(text, now);
        try {
          reply = req ? handleTabRequest(req, deps)
            : { ok: false, error: 'bad-request', message: '요청 형식이 맞지 않거나 너무 오래되었습니다.' };
        } catch (err) {
          console.error('[tab-requests] handler failed:', err);
          reply = { ok: false, error: 'bad-request', message: '앱에서 요청을 처리하지 못했습니다.' };
        }
      }
      try { writeReply(dir, stem, reply); answered++; } catch (err) {
        console.error('[tab-requests] reply failed:', (err as Error).message);
      }
      continue;
    }
    // Leftovers: replies nobody read, temp files of crashed writers.
    const old = name.endsWith(REPLY) ? REPLY_MAX_AGE_MS : name.endsWith('.tmp') ? REQUEST_MAX_AGE_MS : null;
    if (old === null) continue;
    try { if (now - lstatSync(file).mtimeMs > old) unlinkSync(file); } catch { /* gone */ }
  }
  return answered;
}

/** Watches `dir` (fs.watch, backed by a 1 s poll). Returns a stop function. */
export function watchTabRequests(dir: string, deps: TabRequestDeps): () => void {
  try { mkdirSync(dir, { recursive: true }); } catch { /* the poll reports nothing */ }
  let draining = false;
  const drain = (): void => {
    if (draining) return;
    draining = true;
    try { drainTabRequests(dir, deps); } catch (err) { console.error('[tab-requests] drain failed:', err); } finally { draining = false; }
  };
  drain();
  let watcher: ReturnType<typeof watch> | null = null;
  try {
    watcher = watch(dir, (_e, f) => { if (typeof f !== 'string' || f.endsWith(REQ)) drain(); });
    watcher.on('error', () => { /* the poll keeps working */ });
  } catch { /* poll only */ }
  const timer = setInterval(drain, 1_000);
  timer.unref();
  return () => {
    clearInterval(timer);
    watcher?.close();
  };
}
