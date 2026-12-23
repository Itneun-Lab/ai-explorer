import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CACHE_MS, _resetForTests, cachedCliPath, candidatePaths, findOnPath, locateCli, realIsFile, warmCliPath,
  type CliPathDeps,
} from './cliPath.js';

const fakeFs = (files: string[], slow: string[] = []): CliPathDeps => ({
  isFile: (p) => slow.includes(p)
    ? new Promise(() => { /* never answers: a dead network share */ })
    : Promise.resolve(files.includes(p)),
  now: () => 0,
});

afterEach(() => _resetForTests());

describe('candidatePaths', () => {
  it('walks PATH folders in order, PATHEXT inside each, skipping relative and empty entries', () => {
    const env = { Path: String.raw`C:\a;;.;bin;"C:\b c";\rooted;C:rel;\\srv\share`, PATHEXT: '.EXE;.CMD' };
    expect(candidatePaths('claude', env)).toEqual([
      String.raw`C:\a\claude.EXE`, String.raw`C:\a\claude.CMD`,
      String.raw`C:\b c\claude.EXE`, String.raw`C:\b c\claude.CMD`,
      String.raw`\\srv\share\claude.EXE`, String.raw`\\srv\share\claude.CMD`,
    ]);
  });

  it('tries a name that already has a runnable extension as written first', () => {
    expect(candidatePaths('claude.exe', { PATH: String.raw`C:\a`, PATHEXT: '.EXE' }))
      .toEqual([String.raw`C:\a\claude.exe`, String.raw`C:\a\claude.exe.EXE`]);
  });

  it('skips a PATHEXT entry with a space in it, as cmd.exe does', () => {
    expect(candidatePaths('x', { PATH: String.raw`C:\a`, PATHEXT: '.EXE ;.CMD; .BAT' }))
      .toEqual([String.raw`C:\a\x.CMD`]);
  });

  it('uses the Windows default PATHEXT when none is set', () => {
    expect(candidatePaths('x', { PATH: String.raw`C:\a` }).map((p) => p.slice(-4)))
      .toEqual(['.COM', '.EXE', '.BAT', '.CMD']);
  });
});

describe('findOnPath', () => {
  const env = { PATH: String.raw`C:\first;C:\second`, PATHEXT: '.EXE;.CMD' };

  it('answers the first match in PATH order, as cmd.exe would pick it', async () => {
    const deps = fakeFs([String.raw`C:\second\claude.EXE`, String.raw`C:\first\claude.CMD`]);
    expect(await findOnPath('claude', env, deps)).toBe(String.raw`C:\first\claude.CMD`);
  });

  it('gives up (null) when an earlier folder does not answer in time, rather than skipping it', async () => {
    const deps = fakeFs([String.raw`C:\second\claude.CMD`], [String.raw`C:\first\claude.EXE`]);
    expect(await findOnPath('claude', env, deps, 50)).toBeNull();
  });

  it('gives up (null) when an earlier candidate cannot be told apart, rather than skipping it', async () => {
    const deps: CliPathDeps = {
      isFile: async (p) => (p === String.raw`C:\first\claude.CMD` ? null : p === String.raw`C:\second\claude.EXE`),
      now: () => 0,
    };
    expect(await findOnPath('claude', env, deps)).toBeNull();
  });

  it('null when nothing matches', async () => {
    expect(await findOnPath('claude', env, fakeFs([]))).toBeNull();
  });

  it('checks one file at a time', async () => {
    let busy = 0;
    let most = 0;
    const deps: CliPathDeps = {
      isFile: async (p) => {
        busy++; most = Math.max(most, busy);
        await new Promise((r) => setTimeout(r, 2));
        busy--;
        return p === String.raw`C:\second\claude.CMD`;
      },
      now: () => 0,
    };
    expect(await findOnPath('claude', env, deps)).toBe(String.raw`C:\second\claude.CMD`);
    expect(most).toBe(1);
  });

  it('starts no further check once the time is up', async () => {
    let t = 0;
    const asked: string[] = [];
    let answer: (v: boolean) => void = () => {};
    const deps: CliPathDeps = {
      isFile: (p) => { asked.push(p); return new Promise((r) => { answer = r; }); },
      now: () => t,
    };
    expect(await findOnPath('claude', env, deps, 20)).toBeNull();
    t = 1000; // the stuck check comes back long after
    answer(false);
    await new Promise((r) => setTimeout(r, 5));
    expect(asked).toEqual([String.raw`C:\first\claude.EXE`]);
  });
});

describe('locateCli', () => {
  it('leaves anything but a plain program name to cmd.exe as written', async () => {
    const deps = fakeFs([String.raw`C:\a\x.EXE`]);
    const env = { PATH: String.raw`C:\a`, PATHEXT: '.EXE' };
    for (const c of ['x --flag', String.raw`C:\a\x.exe`, '"x"', 'x&y', 'a/b']) {
      expect(await locateCli(c, env, deps)).toBeNull();
    }
    expect(await locateCli('x', env, deps)).toBe(String.raw`C:\a\x.EXE`);
  });

  it('refuses a path cmd.exe would still expand inside quotes (% or !)', async () => {
    for (const dir of [String.raw`C:\100%done`, String.raw`C:\wow!`]) {
      const env = { PATH: dir, PATHEXT: '.CMD' };
      expect(await locateCli('claude', env, fakeFs([join(dir, 'claude.CMD')]))).toBeNull();
    }
  });
});

describe('warmCliPath / cachedCliPath', () => {
  it('ignores the plain shell tab and unusual commands', async () => {
    await warmCliPath('shell');
    await warmCliPath('my tool');
    await warmCliPath(undefined);
    expect(cachedCliPath('shell')).toBeNull();
    expect(cachedCliPath('my tool')).toBeNull();
  });

  it('a start during a stuck lookup waits on it instead of starting another', async () => {
    let calls = 0;
    const deps: CliPathDeps = { isFile: () => { calls++; return new Promise(() => { /* dead share */ }); }, now: () => 0 };
    await warmCliPath('claude', deps, 20);
    await warmCliPath('claude', deps, 20);
    await Promise.all([warmCliPath('claude', deps, 20), warmCliPath('Claude', deps, 20)]);
    expect(calls).toBe(1);
    expect(cachedCliPath('claude', deps)).toBeNull();
  });

  it('serves a looked-up path only while it is fresh', async () => {
    let t = 1000;
    const deps: CliPathDeps = { isFile: async () => true, now: () => t };
    await warmCliPath('claude', deps);
    const found = cachedCliPath('claude', deps);
    expect(found).toMatch(/claude\.[A-Za-z]+$/);
    expect(cachedCliPath('CLAUDE', deps)).toBe(found);
    t += CACHE_MS + 1;
    expect(cachedCliPath('claude', deps)).toBeNull();
  });
});

describe.runIf(process.platform === 'win32')('a real PATH folder', () => {
  it('finds the CLI in PATH, not the one in the current folder', async () => {
    const base = mkdtempSync(join(tmpdir(), 'aie cli path '));
    try {
      const bin = join(base, 'bin (한글) & x');
      const proj = join(base, 'project');
      mkdirSync(bin);
      mkdirSync(proj);
      writeFileSync(join(bin, 'aiefake.cmd'), '@echo off\r\n');
      writeFileSync(join(proj, 'aiefake.cmd'), '@echo off\r\n');
      const env = { PATH: `.;${proj.replace(base, '.')};${bin}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
      expect((await locateCli('aiefake', env))?.toLowerCase()).toBe(join(bin, 'aiefake.cmd').toLowerCase());
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

/** An app execution alias on this PC (stat can't open one: EACCES), if any. */
function anAlias(): string | null {
  const dir = join(process.env['LOCALAPPDATA'] ?? '', 'Microsoft', 'WindowsApps');
  let names: string[] = [];
  try { names = readdirSync(dir).filter((n) => /\.exe$/i.test(n)); } catch { return null; }
  for (const n of names) {
    try { statSync(join(dir, n)); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EACCES') return join(dir, n);
    }
  }
  return null;
}

describe.runIf(process.platform === 'win32')('what counts as a file', () => {
  it('a file yes; a folder or nothing no', async () => {
    const base = mkdtempSync(join(tmpdir(), 'aie isfile '));
    try {
      writeFileSync(join(base, 'a.cmd'), '');
      mkdirSync(join(base, 'b.cmd'));
      expect(await realIsFile(join(base, 'a.cmd'))).toBe(true);
      expect(await realIsFile(join(base, 'b.cmd'))).toBe(false);
      expect(await realIsFile(join(base, 'c.cmd'))).toBe(false);
      expect(await realIsFile(join(base, 'a.cmd', 'x.cmd'))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  const alias = anAlias();
  it.runIf(alias !== null)('an app execution alias stat cannot open is one (cmd.exe runs it)', async () => {
    expect(await realIsFile(alias!)).toBe(true);
  });
});
