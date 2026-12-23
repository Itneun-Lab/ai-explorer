// src/daemon/util/toolVersions.test.ts
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  detectVersions, invalidate, _resetForTests, CACHE_TTL_MS, probesSettled, versionsWithoutProbing,
  lastKnownVersion, leaveOutVersions, probeOneVersion, versionAtLeast,
  VERSIONED_TOOLS, NPM_PACKAGES, realDeps, type ToolVersionsDeps,
} from './toolVersions.js';

beforeEach(() => { _resetForTests(); });

function makeDeps(overrides: Partial<ToolVersionsDeps> = {}): ToolVersionsDeps {
  return {
    execVersion: vi.fn().mockResolvedValue('2.0.0 (Some CLI)'),
    fetchLatestVersion: vi.fn().mockResolvedValue('2.0.0'),
    resolveExecutable: vi.fn().mockImplementation(async (tool: string) => `C:\\npm\\${tool}.cmd`),
    isNpmShim: vi.fn().mockReturnValue(true),
    now: () => 1000,
    ...overrides,
  };
}

describe('toolVersions: an AI-only install leaves OpenCode out', () => {
  it('never runs, looks up or fetches it; its row stays empty', async () => {
    leaveOutVersions(['shell', 'cursor', 'opencode']);
    const deps = makeDeps();
    const result = await detectVersions(deps);
    expect(result.find((v) => v.tool === 'opencode')).toEqual({
      tool: 'opencode', current: null, latest: null, updateAvailable: false, managed: null, path: null,
    });
    expect(deps.execVersion).not.toHaveBeenCalledWith('opencode');
    expect(deps.resolveExecutable).not.toHaveBeenCalledWith('opencode');
    expect(deps.fetchLatestVersion).not.toHaveBeenCalledWith('opencode-ai');
    // The AI CLIs are probed as before.
    expect(result.find((v) => v.tool === 'codex')?.current).toBe('2.0.0');
  });
});

describe('toolVersions: who manages each CLI', () => {
  it("is 'npm' when the command on PATH is npm's shim for the package", async () => {
    const isNpmShim = vi.fn().mockReturnValue(true);
    const result = await detectVersions(makeDeps({ isNpmShim }));
    const claude = result.find((r) => r.tool === 'claude')!;
    expect(claude.managed).toBe('npm');
    expect(claude.path).toBe('C:\\npm\\claude.cmd');
    expect(isNpmShim).toHaveBeenCalledWith('C:\\npm\\claude.cmd', '@anthropic-ai/claude-code');
  });

  it("is 'other' for a native install, even when a newer npm version exists", async () => {
    const resolveExecutable = vi.fn().mockResolvedValue('C:\\Users\\u\\.local\\bin\\claude.exe');
    const isNpmShim = vi.fn().mockReturnValue(false);
    const fetchLatestVersion = vi.fn().mockResolvedValue('9.0.0');
    const result = await detectVersions(makeDeps({ resolveExecutable, isNpmShim, fetchLatestVersion }));
    const claude = result.find((r) => r.tool === 'claude')!;
    expect(claude.updateAvailable).toBe(true);
    expect(claude.managed).toBe('other');
    expect(claude.path).toBe('C:\\Users\\u\\.local\\bin\\claude.exe');
  });

  it("is 'other' for a CLI with no npm package (agy)", async () => {
    const result = await detectVersions(makeDeps());
    expect(result.find((r) => r.tool === 'agy')!.managed).toBe('other');
  });

  it('is null when the CLI is not installed or its location cannot be read', async () => {
    const execVersion = vi.fn().mockImplementation(async (tool: string) => (tool === 'codex' ? null : '1.0.0'));
    const resolveExecutable = vi.fn().mockImplementation(async (tool: string) => (tool === 'claude' ? null : `C:\\npm\\${tool}.cmd`));
    const result = await detectVersions(makeDeps({ execVersion, resolveExecutable }));
    const byTool = Object.fromEntries(result.map((r) => [r.tool, r]));
    expect(byTool.codex!.managed).toBeNull();
    expect(byTool.codex!.path).toBeNull();
    expect(byTool.claude!.managed).toBeNull();
  });

  it('treats a failing shim check as not npm', async () => {
    const isNpmShim = vi.fn().mockImplementation(() => { throw new Error('EACCES'); });
    const result = await detectVersions(makeDeps({ isNpmShim }));
    expect(result.find((r) => r.tool === 'claude')!.managed).toBe('other');
  });

  it('resolves the executable alongside the version probe, not after it', async () => {
    let versionDone = false;
    const execVersion = vi.fn().mockImplementation(() => new Promise((res) => setTimeout(() => { versionDone = true; res('1.0.0'); }, 20)));
    const seen: boolean[] = [];
    const resolveExecutable = vi.fn().mockImplementation(async (tool: string) => { seen.push(versionDone); return `C:\\npm\\${tool}.cmd`; });
    await detectVersions(makeDeps({ execVersion, resolveExecutable }));
    expect(seen.every((done) => !done)).toBe(true);
  });
});

describe('toolVersions.detectVersions', () => {
  it('probes all four tools and returns one entry each', async () => {
    const deps = makeDeps();
    const result = await detectVersions(deps);
    expect(result.map((r) => r.tool)).toEqual([...VERSIONED_TOOLS]);
    expect(deps.execVersion).toHaveBeenCalledTimes(4);
  });

  it('extracts the first semver from messy --version output', async () => {
    const execVersion = vi.fn().mockImplementation(async (tool: string) => {
      if (tool === 'claude') return '2.1.156 (Claude Code)';
      if (tool === 'codex') return 'codex-cli 0.48.0\nsome trailer';
      if (tool === 'agy') return 'Antigravity CLI v1.2.0-beta.3';
      return null; // opencode not installed
    });
    const result = await detectVersions(makeDeps({ execVersion }));
    const byTool = Object.fromEntries(result.map((r) => [r.tool, r]));
    expect(byTool.claude!.current).toBe('2.1.156');
    expect(byTool.codex!.current).toBe('0.48.0');
    expect(byTool.agy!.current).toBe('1.2.0-beta.3');
    expect(byTool.opencode!.current).toBeNull();
  });

  it('fetches latest only for tools with an npm package (agy excluded)', async () => {
    const fetchLatestVersion = vi.fn().mockResolvedValue('9.9.9');
    await detectVersions(makeDeps({ fetchLatestVersion }));
    const pkgs = fetchLatestVersion.mock.calls.map((c) => c[0]).sort();
    expect(pkgs).toEqual(Object.values(NPM_PACKAGES).sort());
    expect(pkgs).toHaveLength(3); // no agy
  });

  it('computes updateAvailable with numeric segment compare (2.1.9 < 2.1.10)', async () => {
    const execVersion = vi.fn().mockResolvedValue('2.1.9');
    const fetchLatestVersion = vi.fn().mockResolvedValue('2.1.10');
    const result = await detectVersions(makeDeps({ execVersion, fetchLatestVersion }));
    const claude = result.find((r) => r.tool === 'claude')!;
    expect(claude.updateAvailable).toBe(true);
  });

  it('updateAvailable is false when current or latest is null', async () => {
    const execVersion = vi.fn().mockResolvedValue(null);
    const result = await detectVersions(makeDeps({ execVersion }));
    for (const entry of result) expect(entry.updateAvailable).toBe(false);
  });

  it('updateAvailable is false when versions are equal', async () => {
    const result = await detectVersions(makeDeps());
    for (const entry of result.filter((r) => r.latest !== null)) {
      expect(entry.updateAvailable).toBe(false);
    }
  });

  it('caches within TTL and re-probes after invalidate()', async () => {
    const deps = makeDeps();
    await detectVersions(deps);
    await detectVersions(deps);
    expect(deps.execVersion).toHaveBeenCalledTimes(4);
    invalidate();
    await detectVersions(deps);
    expect(deps.execVersion).toHaveBeenCalledTimes(8);
  });

  it('re-probes after the cache TTL expires', async () => {
    const now = vi.fn().mockReturnValue(1000);
    const deps = makeDeps({ now });
    await detectVersions(deps);
    now.mockReturnValue(1000 + CACHE_TTL_MS + 1);
    await detectVersions(deps);
    expect(deps.execVersion).toHaveBeenCalledTimes(8);
  });
});

describe('toolVersions: probes running at the same time', () => {
  /** execVersion waits until released; the answer is the version given. */
  function gated(version: string) {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const execVersion = vi.fn().mockImplementation(async () => { await gate; return version; });
    return { deps: makeDeps({ execVersion }), execVersion, release: () => release() };
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('callers at the same time share one probe', async () => {
    const g = gated('2.0.0');
    const a = detectVersions(g.deps);
    const b = detectVersions(g.deps);
    g.release();
    expect(await a).toBe(await b);
    expect(g.execVersion).toHaveBeenCalledTimes(VERSIONED_TOOLS.length);
  });

  it('a probe invalidated while it runs is not cached, nor shared afterwards', async () => {
    const old = gated('1.0.0');
    const first = detectVersions(old.deps);
    invalidate();
    const fresh = makeDeps({ execVersion: vi.fn().mockResolvedValue('3.0.0') });
    expect((await detectVersions(fresh))[0]!.current).toBe('3.0.0');
    old.release();
    expect((await first)[0]!.current).toBe('1.0.0');
    // Cached is the fresh answer, not the invalidated one that ended later.
    expect((await detectVersions(fresh))[0]!.current).toBe('3.0.0');
    expect(fresh.execVersion).toHaveBeenCalledTimes(VERSIONED_TOOLS.length);
  });

  it('probeOneVersion runs one CLI only, and probesSettled waits for it', async () => {
    const g = gated('claude 2.1.337 (Claude Code)');
    const p = probeOneVersion('claude', g.deps);
    let settled = false;
    void probesSettled().then(() => { settled = true; });
    await flush();
    expect(settled).toBe(false);
    g.release();
    expect(await p).toBe('2.1.337');
    await probesSettled();
    expect(settled).toBe(true);
    expect(g.execVersion).toHaveBeenCalledTimes(1);
    expect(g.deps.fetchLatestVersion).not.toHaveBeenCalled();
    // A lone probe doesn't stand in for the full one.
    expect(lastKnownVersion('claude')).toBeNull();
  });

  it('lastKnownVersion reads the last full probe and never probes', async () => {
    expect(lastKnownVersion('claude')).toBeNull();
    await detectVersions(makeDeps({ execVersion: vi.fn().mockImplementation(async (t: string) => (t === 'codex' ? null : '2.0.73')) }));
    expect(lastKnownVersion('claude')).toBe('2.0.73');
    expect(lastKnownVersion('codex')).toBeNull();
  });

  it('versionAtLeast compares the release triple', () => {
    expect(versionAtLeast('2.0.73', '2.0.73')).toBe(true);
    expect(versionAtLeast('2.1.0', '2.0.73')).toBe(true);
    expect(versionAtLeast('10.0.0', '9.9.9')).toBe(true);
    expect(versionAtLeast('2.0.72', '2.0.73')).toBe(false);
    expect(versionAtLeast('1.99.99', '2.0.73')).toBe(false);
  });

  it('probesSettled waits for every probe, an invalidated one too', async () => {
    const g = gated('1.0.0');
    void detectVersions(g.deps);
    invalidate();
    let settled = false;
    void probesSettled().then(() => { settled = true; });
    await flush();
    expect(settled).toBe(false);
    g.release();
    await probesSettled();
    expect(settled).toBe(true);
  });

  it('versionsWithoutProbing gives the running probe, else the last result, and never probes', async () => {
    expect(await versionsWithoutProbing()).toEqual([]);
    const g = gated('1.0.0');
    const running = detectVersions(g.deps);
    const shared = versionsWithoutProbing();
    g.release();
    expect(await shared).toBe(await running);
    invalidate(); // the last result is kept for this
    expect((await versionsWithoutProbing())[0]!.current).toBe('1.0.0');
    expect(g.execVersion).toHaveBeenCalledTimes(VERSIONED_TOOLS.length);
  });
});

describe.runIf(process.platform === 'win32')('toolVersions: where the CLI is (real lookup)', () => {
  // A stand-in CLI (a .cmd that is never run) in a temp folder made the only
  // PATH entry. Nothing else on the machine is looked at or changed.
  const name = 'aie-lookup-probe';
  let dir = '';
  let savedPath: string | undefined;
  const useFolder = (prefix: string): void => {
    dir = mkdtempSync(join(tmpdir(), prefix));
    writeFileSync(join(dir, `${name}.cmd`), '@exit /b 0\r\n');
    process.env.PATH = dir;
  };
  beforeEach(() => { savedPath = process.env.PATH; });
  afterEach(async () => {
    process.env.PATH = savedPath;
    // Not rmSync: on Node 24 (tests; the app's Electron runs Node 22) it ends
    // the process outright for a path with Korean in it.
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = '';
  });

  it('keeps a folder name with Korean in it intact (npm under a Korean user name)', async () => {
    // where.exe prints in the console code page (cp949 on Korean Windows):
    // read as UTF-8 the path came back garbled, naming no file.
    useFolder('aie-한글 폴더-');
    const found = await realDeps.resolveExecutable(name);
    expect(found?.toLowerCase()).toBe(join(dir, `${name}.cmd`).toLowerCase());
  }, 20_000);

  it('a runnable one, as where.exe’s filter would: not a .js or .ps1 PATHEXT lists first', async () => {
    // An earlier folder holds name.js; the Korean one holds name.ps1 beside
    // name.cmd; PATHEXT puts .PS1 and .JS before .CMD. where.exe's first
    // runnable line is the (garbled) Korean name.cmd, so the walk must be too.
    const savedExt = process.env.PATHEXT;
    const early = mkdtempSync(join(tmpdir(), 'aie-early-'));
    try {
      writeFileSync(join(early, `${name}.js`), '');
      useFolder('aie-한글 폴더-');
      writeFileSync(join(dir, `${name}.ps1`), '');
      process.env.PATH = `${early};${dir}`;
      process.env.PATHEXT = '.PS1;.JS;.COM;.EXE;.BAT;.CMD';
      const found = await realDeps.resolveExecutable(name);
      expect(found?.toLowerCase()).toBe(join(dir, `${name}.cmd`).toLowerCase());
    } finally {
      process.env.PATHEXT = savedExt;
      await rm(early, { recursive: true, force: true });
    }
  }, 20_000);

  // Byte-for-byte as before needs a path with nothing for where.exe to
  // garble: on a Korean user name the temp folder itself has Korean in it.
  const ascii = (p: string): boolean => /^[\x20-\x7e]*$/.test(p);
  it.runIf(ascii(tmpdir()))('an ASCII folder is found as before', async () => {
    useFolder('aie-ascii-');
    expect(await realDeps.resolveExecutable(name)).toBe(join(dir, `${name}.cmd`));
  }, 20_000);

  // An app execution alias (WindowsApps\x.exe) that stat can't open, if this
  // machine has one: where.exe's answer stands as it is, not looked up again.
  const aliases = join(process.env['LOCALAPPDATA'] ?? '', 'Microsoft', 'WindowsApps');
  const alias = ((): string | null => {
    let names: string[] = [];
    try { names = readdirSync(aliases).filter((n) => /\.exe$/i.test(n)); } catch { return null; }
    for (const n of names) {
      try { statSync(join(aliases, n)); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EACCES') return n.replace(/\.exe$/i, '');
      }
    }
    return null;
  })();
  it.runIf(alias !== null && ascii(aliases))('an app execution alias keeps where.exe\u2019s answer as it is', async () => {
    process.env.PATH = aliases;
    const where = spawnSync(join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'where.exe'), [alias!], { windowsHide: true });
    const listed = String(where.stdout).split(/\r?\n/).map((l) => l.trim()).find((l) => /\.exe$/i.test(l));
    expect(listed).toBeTruthy();
    expect(await realDeps.resolveExecutable(alias!)).toBe(listed);
  }, 20_000);
});
