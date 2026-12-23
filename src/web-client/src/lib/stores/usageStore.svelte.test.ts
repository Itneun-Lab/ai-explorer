import { describe, expect, it } from 'vitest';
import { UsageStore } from './usageStore.svelte';
import type { UsageReport, UsageTool } from '../api/types';

const report = (tool: UsageTool): UsageReport => ({ tool, fetchedAt: '2026-12-07T00:00:00Z', ok: true, windows: [], notes: [] });

describe('UsageStore', () => {
  it('asks each CLI on its own, and a slow one does not hold the others', async () => {
    let releaseAgy: () => void = () => {};
    const asked: Array<[UsageTool, boolean]> = [];
    const store = new UsageStore(async (tool, refresh) => {
      asked.push([tool, refresh]);
      if (tool === 'agy') await new Promise<void>((r) => { releaseAgy = r; });
      return report(tool);
    });
    store.load(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(asked).toEqual([['claude', true], ['codex', true], ['agy', true]]);
    expect(store.reports.claude?.tool).toBe('claude');
    expect(store.reports.codex?.tool).toBe('codex');
    expect(store.reports.agy).toBeUndefined();
    expect(store.anyLoading).toBe(true);
    store.load(false); // agy still running: not asked twice
    await new Promise((r) => setTimeout(r, 0));
    expect(asked.filter(([t]) => t === 'agy')).toHaveLength(1);
    releaseAgy();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.reports.agy?.tool).toBe('agy');
    expect(store.anyLoading).toBe(false);
  });

  it('keeps the last reading when a request fails, and says why', async () => {
    let fail = false;
    const store = new UsageStore(async (tool) => { if (fail) throw new Error('daemon down'); return report(tool); });
    await store.loadOne('claude');
    fail = true;
    await store.loadOne('claude', true);
    expect(store.reports.claude?.ok).toBe(true);
    expect(store.failed.claude).toBe('daemon down');
    fail = false;
    await store.loadOne('claude', true);
    expect(store.failed.claude).toBeUndefined();
  });

  it('keeps the last numbers through a passing problem, drops them on signing out', async () => {
    let next: UsageReport = report('codex');
    const store = new UsageStore(async () => next);
    await store.loadOne('codex');
    const good = store.reports.codex;
    next = { ...report('codex'), ok: false, problem: 'rate-limited' };
    await store.loadOne('codex', true);
    expect(store.reports.codex?.problem).toBe('rate-limited');
    expect(store.lastGood.codex).toEqual(good);
    next = { ...report('codex'), ok: false, problem: 'signed-out' };
    await store.loadOne('codex', true);
    expect(store.lastGood.codex).toBeUndefined();
  });
});
