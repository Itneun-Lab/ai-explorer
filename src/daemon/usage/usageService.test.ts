import { describe, expect, it } from 'vitest';
import { CACHE_MS, REFRESH_FLOOR_MS, UsageService } from './usageService.js';
import { problemReport, type UsageReport, type UsageTool } from './types.js';

function setup(opts: { blocked?: (t: UsageTool) => boolean; reply?: (t: UsageTool, n: number) => UsageReport | Promise<UsageReport> } = {}) {
  let now = 1_000_000;
  const calls: UsageTool[] = [];
  const fetcher = (tool: UsageTool) => async (): Promise<UsageReport> => {
    calls.push(tool);
    const n = calls.filter((t) => t === tool).length;
    return opts.reply ? opts.reply(tool, n) : { tool, fetchedAt: new Date(now).toISOString(), ok: true, windows: [], notes: [`#${n}`] };
  };
  const service = new UsageService({
    fetchers: { claude: fetcher('claude'), codex: fetcher('codex'), agy: fetcher('agy') },
    now: () => now,
    blocked: opts.blocked ?? (() => false),
  });
  return { service, calls, advance: (ms: number) => { now += ms; } };
}

describe('UsageService', () => {
  it('keeps a reading 5 minutes; refresh asks again after 15 s', async () => {
    const s = setup();
    expect((await s.service.get('claude')).notes).toEqual(['#1']);
    s.advance(CACHE_MS - 1);
    expect((await s.service.get('claude')).notes).toEqual(['#1']);
    s.advance(1);
    expect((await s.service.get('claude')).notes).toEqual(['#2']);
    s.advance(REFRESH_FLOOR_MS - 1);
    expect((await s.service.get('claude', { refresh: true })).notes).toEqual(['#2']);
    s.advance(1);
    expect((await s.service.get('claude', { refresh: true })).notes).toEqual(['#3']);
    expect(s.calls).toEqual(['claude', 'claude', 'claude']);
  });

  it('asks again soon after a reading without numbers', async () => {
    const s = setup({ reply: (t, n) => (n === 1 ? problemReport(t, 0, 'signed-out', 'x') : { tool: t, fetchedAt: '', ok: true, windows: [], notes: [] }) });
    expect((await s.service.get('codex')).ok).toBe(false);
    s.advance(REFRESH_FLOOR_MS);
    expect((await s.service.get('codex')).ok).toBe(true);
  });

  it('after a 429 nothing is asked before retryAt, refresh included', async () => {
    const s = setup({ reply: (t) => problemReport(t, 0, 'rate-limited', 'x', new Date(1_000_000 + 10 * 60_000).toISOString()) });
    await s.service.get('claude');
    s.advance(9 * 60_000);
    await s.service.get('claude', { refresh: true });
    expect(s.calls).toEqual(['claude']);
    s.advance(60_000);
    await s.service.get('claude', { refresh: true });
    expect(s.calls).toEqual(['claude', 'claude']);
  });

  it('one request per CLI at a time; settled waits for it', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const s = setup({ reply: async (t) => { await gate; return { tool: t, fetchedAt: '', ok: true, windows: [], notes: [] }; } });
    const a = s.service.get('agy');
    const b = s.service.get('agy', { refresh: true });
    expect(a).toBe(b);
    let settled = false;
    const wait = s.service.settled('agy').then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await wait;
    expect(settled).toBe(true);
    expect(s.calls).toEqual(['agy']);
    await s.service.settled('claude'); // nothing running: resolves
  });

  it('a thrown fetch becomes an error report without its text', async () => {
    const s = setup({ reply: () => { throw new Error('Bearer secret-token failed'); } });
    const r = await s.service.get('claude');
    expect(r).toMatchObject({ ok: false, problem: 'error' });
    expect(JSON.stringify(r)).not.toContain('secret');
    const t = setup({ reply: () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); } });
    expect((await t.service.get('codex')).message).toContain('늦어');
  });

  it('while the app updates a CLI its reading is not started', async () => {
    let updating = true;
    const s = setup({ blocked: (t) => t === 'agy' && updating });
    expect((await s.service.get('agy')).problem).toBe('updating');
    expect(s.calls).toEqual([]);
    updating = false;
    expect((await s.service.get('agy')).ok).toBe(true);
    // A reading taken before keeps showing during a later update.
    updating = true;
    s.advance(CACHE_MS);
    expect((await s.service.get('agy')).notes).toEqual(['#1']);
  });

  it('during an update an old reading without numbers gives way to "updating"', async () => {
    let updating = false;
    const s = setup({ blocked: () => updating, reply: (t) => problemReport(t, 0, 'not-installed', 'x') });
    expect((await s.service.get('agy')).problem).toBe('not-installed');
    updating = true;
    s.advance(REFRESH_FLOOR_MS);
    expect((await s.service.get('agy')).problem).toBe('updating');
  });

  it('repeated window ids and notes are made unique (the panel keys rows by them)', async () => {
    const w = (id: string) => ({ id, label: id, usedPct: 1, resetsAt: null, durationSec: null });
    const s = setup({ reply: (t) => ({ tool: t, fetchedAt: '', ok: true, windows: [w('a'), w('a'), w('b'), w('a')], notes: ['n', 'n'] }) });
    const r = await s.service.get('codex');
    expect(r.windows.map((x) => x.id)).toEqual(['a', 'a_2', 'b', 'a_3']);
    expect(r.notes).toEqual(['n']);
  });
});
