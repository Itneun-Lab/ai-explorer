import { describe, expect, it } from 'vitest';
import { autoUpdateOutdatedClis, isAutoUpdateEnabled, type CliUpdateProgress } from './cliAutoUpdate.js';
import type { ToolVersionInfo } from './toolVersions.js';

const v = (tool: string, current: string, latest: string, managed: 'npm' | 'other' = 'npm'): ToolVersionInfo =>
  ({ tool, current, latest, updateAvailable: current !== latest, managed, path: null } as ToolVersionInfo);

describe('autoUpdateOutdatedClis', () => {
  it('leaves a CLI from its own installer alone, even when npm has a newer version', async () => {
    const installed: string[] = [];
    const r = await autoUpdateOutdatedClis({
      detect: async () => [v('claude', '2.0.0', '2.1.0', 'other'), v('codex', '0.40.0', '0.41.0')],
      update: async (pkg) => { installed.push(pkg); return { ok: true }; },
    });
    expect(installed).toEqual(['@openai/codex']);
    expect(r.updated).toEqual(['codex']);
    expect(r.failed).toEqual([]);
  });

  it('does not update when where the CLI lives is unknown', async () => {
    const installed: string[] = [];
    await autoUpdateOutdatedClis({
      detect: async () => [{ ...v('claude', '2.0.0', '2.1.0'), managed: null }],
      update: async (pkg) => { installed.push(pkg); return { ok: true }; },
    });
    expect(installed).toEqual([]);
  });

  it('installs only outdated CLIs, announcing each install first', async () => {
    const events: string[] = [];
    const r = await autoUpdateOutdatedClis({
      detect: async () => [v('claude', '2.0.1', '2.0.1'), v('codex', '0.40.0', '0.41.0')],
      onInstall: (u: CliUpdateProgress) => events.push(`show ${u.tool} ${u.from}->${u.to}`),
      update: async (pkg) => { events.push(`install ${pkg}`); return { ok: true }; },
    });
    expect(events).toEqual(['show codex 0.40.0->0.41.0', 'install @openai/codex']);
    expect(r).toMatchObject({ ran: true, updated: ['codex'], failed: [], skipped: [], held: [] });
  });

  it('sorts in-use and failed installs apart', async () => {
    const r = await autoUpdateOutdatedClis({
      detect: async () => [v('claude', '1.0.0', '1.1.0'), v('codex', '0.40.0', '0.41.0')],
      update: async (pkg) => pkg.includes('codex')
        ? { ok: false, reason: 'in-use', detail: 'running' }
        : { ok: false, reason: 'failed', detail: 'npm exited 1' },
    });
    expect(r.skipped).toEqual(['codex']);
    expect(r.failed).toEqual(['claude']);
  });

  it('gives up for this start when the version check is too slow', async () => {
    let installed = false;
    const r = await autoUpdateOutdatedClis({
      checkTimeoutMs: 20,
      detect: () => new Promise((res) => setTimeout(() => res([v('codex', '0.40.0', '0.41.0')]), 200)),
      update: async () => { installed = true; return { ok: true }; },
    });
    expect(r.ran).toBe(false);
    expect(installed).toBe(false);
  });

  it('treats a failed check as nothing to do', async () => {
    const r = await autoUpdateOutdatedClis({ detect: async () => { throw new Error('offline'); } });
    expect(r).toMatchObject({ ran: true, updated: [], failed: [], skipped: [] });
  });

  it('a throwing splash callback does not stop the install', async () => {
    const r = await autoUpdateOutdatedClis({
      detect: async () => [v('codex', '0.40.0', '0.41.0')],
      onInstall: () => { throw new Error('no window'); },
      update: async () => ({ ok: true }),
    });
    expect(r.updated).toEqual(['codex']);
  });
});

describe('autoUpdateOutdatedClis — progress for the splash', () => {
  it('reports n/total and each phase the install goes through', async () => {
    const seen: string[] = [];
    await autoUpdateOutdatedClis({
      detect: async () => [v('claude', '1.0.0', '1.1.0'), v('agy', '1.0.0', '1.0.0'), v('codex', '0.40.0', '0.41.0')],
      onInstall: (u) => seen.push(`${u.index}/${u.total} ${u.tool} ${u.phase}`),
      update: async (pkg, onPhase) => {
        onPhase('install'); // the guard's own start signal — already shown
        onPhase('verify');
        if (pkg.includes('codex')) onPhase('reinstall');
        return { ok: true };
      },
    });
    expect(seen).toEqual([
      '1/2 claude install', '1/2 claude verify',
      '2/2 codex install', '2/2 codex verify', '2/2 codex reinstall',
    ]);
  });

  it('does not count held-back CLIs in the total', async () => {
    const seen: string[] = [];
    await autoUpdateOutdatedClis({
      now: 2000,
      heldBack: { claude: { version: '1.1.0', at: 1000 } },
      detect: async () => [v('claude', '1.0.0', '1.1.0'), v('codex', '0.40.0', '0.41.0')],
      onInstall: (u) => seen.push(`${u.index}/${u.total} ${u.tool}`),
      update: async () => ({ ok: true }),
    });
    expect(seen).toEqual(['1/1 codex']);
  });
});

describe('autoUpdateOutdatedClis — failed versions are held back', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const failing = async () => ({ ok: false as const, reason: 'failed' as const, detail: 'npm exited 1' });

  it('records a failed or blocked install so the next start skips it', async () => {
    const r = await autoUpdateOutdatedClis({
      now: 1000,
      detect: async () => [v('claude', '1.0.0', '1.1.0'), v('codex', '0.40.0', '0.41.0')],
      update: async (pkg) => pkg.includes('codex')
        ? { ok: false, reason: 'in-use', detail: 'running' } : failing(),
    });
    expect(r.heldNext).toEqual({ claude: { version: '1.1.0', at: 1000 }, codex: { version: '0.41.0', at: 1000 } });
  });

  it('skips the same version within a day — no splash, no install', async () => {
    let calls = 0;
    const r = await autoUpdateOutdatedClis({
      now: 1000 + DAY - 1,
      heldBack: { codex: { version: '0.41.0', at: 1000 } },
      detect: async () => [v('codex', '0.40.0', '0.41.0')],
      onInstall: () => { calls++; },
      update: async () => { calls++; return { ok: true }; },
    });
    expect(calls).toBe(0);
    expect(r.held).toEqual(['codex']);
    expect(r.heldNext).toEqual({ codex: { version: '0.41.0', at: 1000 } });
  });

  it('retries after a day, or at once when a newer version is out', async () => {
    for (const [now, latest] of [[1000 + DAY, '0.41.0'], [2000, '0.42.0']] as const) {
      const r = await autoUpdateOutdatedClis({
        now,
        heldBack: { codex: { version: '0.41.0', at: 1000 } },
        detect: async () => [v('codex', '0.40.0', latest)],
        update: async () => ({ ok: true }),
      });
      expect(r.updated).toEqual(['codex']);
      expect(r.heldNext).toEqual({});
    }
  });

  it('keeps the hold while offline (latest unknown) or the version is unreadable', async () => {
    const held = { codex: { version: '0.41.0', at: 1000 } };
    for (const info of [
      { ...v('codex', '0.40.0', '0.40.0'), latest: null, updateAvailable: false },
      { ...v('codex', '0.40.0', '0.40.0'), current: null, latest: '0.41.0', updateAvailable: false, managed: null },
    ] as ToolVersionInfo[]) {
      const r = await autoUpdateOutdatedClis({ now: 2000, heldBack: held, detect: async () => [info] });
      expect(r.heldNext).toEqual(held);
    }
  });

  it('forgets the hold when the CLI is no longer one npm updates', async () => {
    const r = await autoUpdateOutdatedClis({
      now: 2000,
      heldBack: { codex: { version: '0.41.0', at: 1000 } },
      detect: async () => [v('codex', '0.40.0', '0.41.0', 'other')],
    });
    expect(r.heldNext).toEqual({});
  });

  it('an install whose running check could not be read counts as skipped, not failed', async () => {
    const r = await autoUpdateOutdatedClis({
      now: 1000,
      detect: async () => [v('codex', '0.40.0', '0.41.0')],
      update: async () => ({ ok: false, reason: 'unverified', detail: 'WMI' }),
    });
    expect([r.skipped, r.failed]).toEqual([['codex'], []]);
  });

  it('leaves the CLIs matched by leaveAlone untouched, held-back record included', async () => {
    const installed: string[] = [];
    const held = { claude: { version: '2.1.0', at: 500 } };
    const r = await autoUpdateOutdatedClis({
      now: 1000,
      heldBack: held,
      detect: async () => [v('claude', '2.0.0', '2.1.0'), v('codex', '0.40.0', '0.41.0'), v('opencode', '1.0.0', '1.0.0')],
      leaveAlone: (x) => x.tool !== 'codex',
      update: async (pkg) => { installed.push(pkg); return { ok: true }; },
    });
    expect(installed).toEqual(['@openai/codex']);
    // Listed whether or not an update is out: the notice names them all.
    expect(r.leftAlone).toEqual(['claude', 'opencode']);
    expect(r.heldNext).toEqual(held);
  });

  it('checkOnly installs nothing but still says which were left alone', async () => {
    const installed: string[] = [];
    const r = await autoUpdateOutdatedClis({
      detect: async () => [v('claude', '2.0.0', '2.1.0'), v('codex', '0.40.0', '0.41.0')],
      leaveAlone: (x) => x.tool === 'claude',
      checkOnly: true,
      update: async (pkg) => { installed.push(pkg); return { ok: true }; },
    });
    expect(installed).toEqual([]);
    expect([r.ran, r.leftAlone, r.updated]).toEqual([true, ['claude'], []]);
  });

  it('so does one whose npm root could not be read', async () => {
    const r = await autoUpdateOutdatedClis({
      now: 1000,
      detect: async () => [v('codex', '0.40.0', '0.41.0')],
      update: async () => ({ ok: false, reason: 'no-npm-root', detail: 'npm root -g: exit 1' }),
    });
    expect([r.skipped, r.failed]).toEqual([['codex'], []]);
    // Held for a day like the other skips: not retried at every start.
    expect(r.heldNext).toEqual({ codex: { version: '0.41.0', at: 1000 } });
  });

  it('forgets the hold once the CLI is up to date', async () => {
    const r = await autoUpdateOutdatedClis({
      now: 2000,
      heldBack: { codex: { version: '0.41.0', at: 1000 } },
      detect: async () => [v('codex', '0.41.0', '0.41.0')],
    });
    expect(r.heldNext).toEqual({});
  });
});

describe('isAutoUpdateEnabled', () => {
  it('is on unless explicitly turned off — no daily limit', () => {
    expect(isAutoUpdateEnabled(undefined)).toBe(true);
    expect(isAutoUpdateEnabled(true)).toBe(true);
    expect(isAutoUpdateEnabled(false)).toBe(false);
  });
});
