import { describe, expect, it } from 'vitest';
import { guardedNpmUpdate, listRunningExecutables, powershell, type GuardDeps } from './npmUpdateGuard.js';

function deps(over: Partial<GuardDeps> & { installs?: Array<[string, boolean]> } = {}): GuardDeps & { installs: Array<[string, boolean]> } {
  const installs = over.installs ?? [];
  return {
    globalRoot: async () => 'C:\\npm\\node_modules',
    runningUnder: async () => [],
    exists: async () => true,
    damagedUnder: async () => [],
    install: async (pkg, force) => { installs.push([pkg, force]); return { ok: true }; },
    sleep: async () => {},
    ...over,
    installs,
  };
}

describe('guardedNpmUpdate', () => {
  it('installs when nothing from the package is running and the result is intact', async () => {
    const d = deps();
    expect(await guardedNpmUpdate('@openai/codex', d)).toEqual({ ok: true });
    expect(d.installs).toEqual([['@openai/codex', false]]);
  });

  it('skips the install while the package binary is still running', async () => {
    const d = deps({ runningUnder: async () => ['C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.exe'] });
    const r = await guardedNpmUpdate('@openai/codex', d);
    expect(r).toMatchObject({ ok: false, reason: 'in-use' });
    expect(d.installs).toEqual([]);
  });

  it('waits for a just-closed tab to let go of the binary', async () => {
    let calls = 0;
    const d = deps({ runningUnder: async () => (++calls < 3 ? ['x.exe'] : []) });
    expect(await guardedNpmUpdate('@openai/codex', d)).toEqual({ ok: true });
    expect(d.installs).toHaveLength(1);
  });

  it('does not install over an installed CLI when the process list cannot be read', async () => {
    const d = deps({ runningUnder: async () => { throw new Error('WMI unavailable'); } });
    const r = await guardedNpmUpdate('@openai/codex', d);
    expect(r).toMatchObject({ ok: false, reason: 'unverified' });
    expect(d.installs).toEqual([]);
  });

  it('a read failure while waiting for a closing tab is unverified too, not "gone"', async () => {
    let calls = 0;
    const d = deps({ runningUnder: async () => { if (++calls === 1) return ['x.exe']; throw new Error('timeout'); } });
    expect(await guardedNpmUpdate('@openai/codex', d)).toMatchObject({ ok: false, reason: 'unverified' });
    expect(d.installs).toEqual([]);
  });

  it('a first install (package folder absent) goes ahead without the check', async () => {
    const d = deps({ runningUnder: async () => { throw new Error('WMI unavailable'); }, exists: async () => false });
    expect(await guardedNpmUpdate('@openai/codex', d)).toEqual({ ok: true });
    expect(d.installs).toEqual([['@openai/codex', false]]);
  });

  it('looks under the scoped package folder', async () => {
    const seen: string[] = [];
    const d = deps({ runningUnder: async (dir) => { seen.push(dir); return []; } });
    await guardedNpmUpdate('@openai/codex', d);
    expect(seen[0]?.replace(/\//g, '\\')).toBe('C:\\npm\\node_modules\\@openai\\codex');
  });

  it('reinstalls once with --force when an exe comes out damaged', async () => {
    let checks = 0;
    const d = deps({ damagedUnder: async () => (checks++ === 0 ? ['codex.exe'] : []) });
    expect(await guardedNpmUpdate('@openai/codex', d)).toEqual({ ok: true });
    expect(d.installs).toEqual([['@openai/codex', false], ['@openai/codex', true]]);
  });

  it('fails when the reinstall is still damaged', async () => {
    const d = deps({ damagedUnder: async () => ['codex.exe'] });
    expect(await guardedNpmUpdate('@openai/codex', d)).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('reports its phases: install, verify, and reinstall on damage', async () => {
    const phases: string[] = [];
    let checks = 0;
    const d = deps({ damagedUnder: async () => (checks++ === 0 ? ['codex.exe'] : []) });
    await guardedNpmUpdate('@openai/codex', d, (p) => phases.push(p));
    expect(phases).toEqual(['install', 'verify', 'reinstall']);
  });

  it('a throwing phase listener does not break the install', async () => {
    const d = deps();
    expect(await guardedNpmUpdate('@openai/codex', d, () => { throw new Error('x'); })).toEqual({ ok: true });
  });

  it('does not install when npm root -g fails: nothing could be checked', async () => {
    const d = deps({ globalRoot: async () => { throw new Error('exit 1'); } });
    expect(await guardedNpmUpdate('opencode-ai', d)).toEqual({ ok: false, reason: 'no-npm-root', detail: 'npm root -g: exit 1' });
    expect(d.installs).toEqual([]);
  });

  it('nor when it prints nothing', async () => {
    const d = deps({ globalRoot: async () => null });
    expect(await guardedNpmUpdate('opencode-ai', d)).toMatchObject({ ok: false, reason: 'no-npm-root' });
    expect(d.installs).toEqual([]);
  });
});

describe.runIf(process.platform === 'win32')('listRunningExecutables (real PowerShell)', () => {
  const madeByPowerShell = (list: string[]): boolean => list.some((p) => /\\powershell\.exe$/i.test(p));

  it('lists running executables, the querying PowerShell among them', async () => {
    expect(madeByPowerShell(await listRunningExecutables())).toBe(true);
  }, 60_000);

  it('falls back to Get-Process when the WMI query fails, instead of an empty list', async () => {
    expect(madeByPowerShell(await listRunningExecutables('Win32_NoSuchClass'))).toBe(true);
  }, 60_000);

  it('reads Korean intact across the pipe’s chunks (a long process list)', async () => {
    // A CLI running from npm's folder under a Korean user name must still
    // match that folder. 300 KB is several 64 KB pipe reads; 65536 is no
    // multiple of 3, so some 3-byte character falls across a break.
    expect((await powershell(`'가' * 100000`)).trim()).toBe('가'.repeat(100000));
  }, 60_000);
});
