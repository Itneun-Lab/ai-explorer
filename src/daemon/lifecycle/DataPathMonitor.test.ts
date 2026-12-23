import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DataPathMonitor, type DataPathStatus } from './DataPathMonitor.js';

describe('DataPathMonitor', () => {
  it('reports unreachable after two failures and recovers on the next success', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ai-explorer-dpm-'));
    const path = join(root, 'data');
    const seen: DataPathStatus[] = [];
    const m = new DataPathMonitor({ path });
    m.onChange((s) => seen.push(s));
    try {
      await m.check(); // missing, 1st failure — not reported yet
      expect(m.status().ok).toBe(true);
      await m.check(); // 2nd failure
      expect(m.status()).toMatchObject({ ok: false, reason: 'ENOENT' });
      await m.check(); // still failing — no duplicate event
      expect(seen).toHaveLength(1);
      (await import('node:fs')).mkdirSync(path);
      await m.check();
      expect(m.status().ok).toBe(true);
      expect(seen.map((s) => s.ok)).toEqual([false, true]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('treats a hung probe as a timeout and never stacks probes', async () => {
    let calls = 0;
    const m = new DataPathMonitor({
      path: 'X:\\data', timeoutMs: 20, failThreshold: 1,
      probe: () => { calls++; return new Promise<void>(() => { /* never settles */ }); },
    });
    await m.check();
    expect(m.status()).toMatchObject({ ok: false, reason: 'timeout' });
    await m.check(); // previous probe still pending
    expect(calls).toBe(1);
  });

  it('follows a data folder changed in settings and clears the old outage', async () => {
    let current = 'C:\\default\\Data'; // fresh-install default, never created
    const probed: string[] = [];
    const m = new DataPathMonitor({
      path: () => current, failThreshold: 1,
      probe: async (p) => { probed.push(p); if (p.startsWith('C:\\default')) throw Object.assign(new Error('x'), { code: 'ENOENT' }); },
    });
    await m.check();
    expect(m.status()).toMatchObject({ ok: false, path: 'C:\\default\\Data' });
    current = 'D:\\chosen';
    await m.check();
    expect(m.status()).toEqual({ ok: true, path: 'D:\\chosen' });
    expect(probed.at(-1)).toBe('D:\\chosen');
  });

  it('does not probe until the first-run screen confirms the folder', async () => {
    let confirmed = false;
    let calls = 0;
    const m = new DataPathMonitor({
      path: 'C:\\default\\Data', failThreshold: 1, enabled: () => confirmed,
      probe: async () => { calls++; throw Object.assign(new Error('x'), { code: 'ENOENT' }); },
    });
    await m.check();
    await m.check();
    expect(calls).toBe(0);
    expect(m.status().ok).toBe(true);
    confirmed = true;
    await m.check();
    expect(m.status()).toMatchObject({ ok: false, reason: 'ENOENT' });
  });
});
