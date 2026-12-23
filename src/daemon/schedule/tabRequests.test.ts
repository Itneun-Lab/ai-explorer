import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asciiJson, drainTabRequests, localText, parseTabRequest, type TabRequestDeps } from './tabRequests.js';
import type { ScheduleView } from './ScheduleService.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ai-explorer-tabreq-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const NOW = new Date('2026-12-07T21:00').getTime();

const view = (over: Partial<ScheduleView> = {}): ScheduleView => ({
  id: 'sch1', name: '야간 시험', when: { kind: 'daily', timeHm: '22:03', days: (1 << 1) | (1 << 5) }, prompt: 'p',
  enabled: true, createdAt: NOW, nextAt: new Date('2026-12-07T22:03').getTime(),
  target: { sessionId: 'tab-a', label: '야간', state: 'running' }, running: null, watching: false, lastRun: null, ...over,
});

function deps(): TabRequestDeps & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    tabNonceMatches: (tab, nonce) => tab === 'tab-a' && nonce === 'n-a',
    service: {
      list: (s) => { calls.push(['list', s]); return [view()]; },
      runs: (l, s) => { calls.push(['runs', l, s]); return []; },
      add: (input, s) => { calls.push(['add', input, s]); return { ok: true, schedule: view(), existed: false }; },
      setEnabled: (id, on, s) => { calls.push(['setEnabled', id, on, s]); return { ok: true, schedule: view({ enabled: on }) }; },
      runNow: (id, s) => { calls.push(['runNow', id, s]); return { ok: true }; },
      remove: (id, s) => { calls.push(['remove', id, s]); return { ok: false, error: 'not-found', message: '그 예약이 없습니다.' }; },
    },
  };
}

const put = (stem: string, body: unknown) => writeFileSync(join(dir, `${stem}.req.json`), typeof body === 'string' ? body : JSON.stringify(body));
const reply = (stem: string) => JSON.parse(readFileSync(join(dir, `${stem}.reply.json`), 'utf8')) as Record<string, unknown>;
const base = { v: 1, ts: NOW, tabId: 'tab-a', nonce: 'n-a' };

describe('parseTabRequest', () => {
  it('accepts a fresh, well-formed request (BOM allowed)', () => {
    expect(parseTabRequest('﻿' + JSON.stringify({ ...base, op: 'add', name: 'n', prompt: 'p', daily: '22:03', days: ['mon'] }), NOW))
      .toEqual({ ts: NOW, tabId: 'tab-a', nonce: 'n-a', op: 'add', name: 'n', prompt: 'p', daily: '22:03', days: ['mon'] });
  });
  it('refuses wrong version, unknown op, stale or future ts, missing ids', () => {
    expect(parseTabRequest(JSON.stringify({ ...base, v: 2, op: 'list' }), NOW)).toBeNull();
    expect(parseTabRequest(JSON.stringify({ ...base, op: 'drop' }), NOW)).toBeNull();
    expect(parseTabRequest(JSON.stringify({ ...base, op: 'list', ts: NOW - 31_000 }), NOW)).toBeNull();
    expect(parseTabRequest(JSON.stringify({ ...base, op: 'list', ts: NOW + 31_000 }), NOW)).toBeNull();
    expect(parseTabRequest(JSON.stringify({ ...base, op: 'list', nonce: '' }), NOW)).toBeNull();
    expect(parseTabRequest('not json', NOW)).toBeNull();
    expect(parseTabRequest('[]', NOW)).toBeNull();
  });
  it('days given but unreadable is refused, not dropped (dropped would mean every day)', () => {
    const add = (days: unknown) => JSON.stringify({ ...base, op: 'add', name: 'n', prompt: 'p', daily: '22:03', days });
    expect(parseTabRequest(add('mon'), NOW)).toBeNull();
    expect(parseTabRequest(add([1]), NOW)).toBeNull();
    expect(parseTabRequest(add(Array(15).fill('mon')), NOW)).toBeNull();
    expect(parseTabRequest(add(Array(8).fill('mon')), NOW)?.days).toHaveLength(8); // repeats: the service reads them
    expect(parseTabRequest(add(null), NOW)?.days).toBeUndefined();
  });
});

describe('drainTabRequests', () => {
  it('answers a request with the tab’s own schedules, in ASCII', () => {
    const d = deps();
    put('a1', { ...base, op: 'list' });
    expect(drainTabRequests(dir, d, NOW)).toBe(1);
    expect(existsSync(join(dir, 'a1.req.json'))).toBe(false);
    const raw = readFileSync(join(dir, 'a1.reply.json'), 'utf8');
    expect(/^[\x20-\x7e]*$/.test(raw)).toBe(true);
    const r = reply('a1');
    expect(r['ok']).toBe(true);
    expect((r['schedules'] as Record<string, unknown>[])[0]).toMatchObject({
      id: 'sch1', name: '야간 시험', kind: 'daily', time: '22:03', days: ['mon', 'fri'], nextLocal: '2026-12-07 22:03',
    });
    expect(d.calls).toEqual([['list', 'tab-a']]);
  });

  it('never reads its own replies as requests', () => {
    const d = deps();
    put('a1', { ...base, op: 'list' });
    drainTabRequests(dir, d, NOW);
    drainTabRequests(dir, d, NOW);
    expect(d.calls).toHaveLength(1);
  });

  it('wrong nonce: bad-token, nothing done', () => {
    const d = deps();
    put('a1', { ...base, op: 'remove', id: 'sch1', nonce: 'other' });
    drainTabRequests(dir, d, NOW);
    expect(reply('a1')).toMatchObject({ ok: false, error: 'bad-token' });
    expect(d.calls).toHaveLength(0);
  });

  it('every op passes the calling tab as the scope', () => {
    const d = deps();
    put('1', { ...base, op: 'add', name: 'n', prompt: 'p', at: '2026-12-08 10:00' });
    put('2', { ...base, op: 'disable', id: 'sch1' });
    put('3', { ...base, op: 'run-now', id: 'sch1' });
    put('4', { ...base, op: 'remove', id: 'sch9' });
    put('5', { ...base, op: 'runs', limit: 500 });
    put('6', { ...base, op: 'enable' });
    drainTabRequests(dir, d, NOW);
    expect(d.calls).toEqual(expect.arrayContaining([
      ['add', { name: 'n', prompt: 'p', at: '2026-12-08 10:00' }, 'tab-a'],
      ['setEnabled', 'sch1', false, 'tab-a'],
      ['runNow', 'sch1', 'tab-a'],
      ['remove', 'sch9', 'tab-a'],
      ['runs', 100, 'tab-a'],
    ]));
    expect(reply('4')).toMatchObject({ ok: false, error: 'not-found' });
    expect(reply('6')).toMatchObject({ ok: false, error: 'bad-request' });
  });

  it('malformed or too large: an error reply; stale: dropped unanswered', () => {
    const d = deps();
    put('bad', 'nope');
    put('big', JSON.stringify({ ...base, op: 'add', prompt: 'x'.repeat(70 * 1024) }));
    put('old', { ...base, op: 'list' });
    const t = (NOW - 60_000) / 1000;
    utimesSync(join(dir, 'old.req.json'), t, t);
    drainTabRequests(dir, d, NOW);
    expect(reply('bad')).toMatchObject({ ok: false, error: 'bad-request' });
    expect(reply('big')).toMatchObject({ ok: false, error: 'bad-request' });
    expect(existsSync(join(dir, 'old.req.json'))).toBe(false);
    expect(existsSync(join(dir, 'old.reply.json'))).toBe(false);
    expect(d.calls).toHaveLength(0);
  });

  it('cleans up replies nobody read and stale temp files; leaves fresh ones', () => {
    for (const n of ['x.reply.json', 'y.tmp', 'z.tmp', 'w.reply.json']) writeFileSync(join(dir, n), '{}');
    const old = (NOW - 5 * 60_000) / 1000;
    utimesSync(join(dir, 'x.reply.json'), old, old);
    utimesSync(join(dir, 'y.tmp'), old, old);
    const fresh = NOW / 1000;
    utimesSync(join(dir, 'z.tmp'), fresh, fresh);
    utimesSync(join(dir, 'w.reply.json'), fresh, fresh);
    drainTabRequests(dir, deps(), NOW);
    expect(readdirSync(dir).sort()).toEqual(['w.reply.json', 'z.tmp']);
  });

  it('a missing folder is fine', () => {
    expect(drainTabRequests(join(dir, 'nope'), deps(), NOW)).toBe(0);
  });

  it('only plain files are read; the reply leaves no temp file behind', () => {
    const d = deps();
    mkdirSync(join(dir, 'odd.req.json'));
    put('a1', { ...base, op: 'list' });
    expect(drainTabRequests(dir, d, NOW)).toBe(1);
    expect(existsSync(join(dir, 'odd.reply.json'))).toBe(false);
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(d.calls).toEqual([['list', 'tab-a']]);
  });

  it('a folder swapped for a link (junction) is not used', () => {
    const real = join(dir, 'real');
    mkdirSync(real);
    writeFileSync(join(real, 'a1.req.json'), JSON.stringify({ ...base, op: 'list' }));
    const link = join(dir, 'link');
    symlinkSync(real, link, 'junction');
    const d = deps();
    expect(drainTabRequests(link, d, NOW)).toBe(0);
    expect(readdirSync(real)).toEqual(['a1.req.json']);
    expect(d.calls).toEqual([]);
  });
});

describe('helpers', () => {
  it('asciiJson escapes everything outside ASCII', () => {
    expect(asciiJson({ a: '한 — “x” 😀' })).toBe('{"a":"\\ud55c \\u2014 \\u201cx\\u201d \\ud83d\\ude00"}');
    expect(JSON.parse(asciiJson({ a: '한 😀' }))).toEqual({ a: '한 😀' });
  });
  it('localText', () => {
    expect(localText(new Date('2026-12-08T09:05').getTime())).toBe('2026-12-08 09:05');
    expect(localText(null)).toBeNull();
  });
  it('time is read when draining', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      put('a1', { ...base, op: 'list' });
      utimesSync(join(dir, 'a1.req.json'), NOW / 1000, NOW / 1000);
      expect(drainTabRequests(dir, deps())).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
