import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  forwardedArgs, isElevated, isListed, launchElevated, quoteArg, readRunAsAdmin, relaunchElevatedIfConfigured, waitForPredecessor,
} from './elevation';

describe('quoteArg', () => {
  it('leaves plain args alone', () => {
    expect(quoteArg('--cwd')).toBe('--cwd');
    expect(quoteArg('D:\\work\\proj')).toBe('D:\\work\\proj');
  });
  it('quotes spaces and doubles a trailing backslash before the closing quote', () => {
    expect(quoteArg('D:\\AI Explorer')).toBe('"D:\\AI Explorer"');
    expect(quoteArg('D:\\My Dir\\')).toBe('"D:\\My Dir\\\\"');
  });
  it('escapes embedded quotes', () => {
    expect(quoteArg('a "b"')).toBe('"a \\"b\\""');
    expect(quoteArg('')).toBe('""');
  });
});

describe('forwardedArgs', () => {
  it('passes on only the folder and tool asked for', () => {
    expect(forwardedArgs({ cwd: 'D:\\x', tool: 'claude' })).toEqual(['--cwd', 'D:\\x', '--tool', 'claude']);
    expect(forwardedArgs({ cwd: null, tool: null })).toEqual([]);
    expect(forwardedArgs({ cwd: null, tool: 'codex' })).toEqual(['--tool', 'codex']);
  });
  it('makes a relative folder absolute (the elevated copy starts elsewhere)', () => {
    expect(forwardedArgs({ cwd: 'proj', tool: null })).toEqual(['--cwd', resolve('proj')]);
  });
});

describe.runIf(process.platform === 'win32')('launchElevated (real PowerShell, verb Open: no UAC)', () => {
  it('hands the program every argument intact, whatever quotes a folder name holds', async () => {
    const base = mkdtempSync(join(tmpdir(), 'aie elev '));
    try {
      const out = join(base, 'argv.json');
      const script = join(base, "dump ’s.cjs");
      writeFileSync(script, `require('fs').writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));\n`);
      const tricky = [
        '--cwd', "D:\\it’s ‘q’ ‚x‛ 'y' 한글 $env:USERNAME `n", '--tool', 'claude',
        'C:\\My Dir\\', 'a "b"', '',
      ];
      expect(launchElevated(process.execPath, [script, out, ...tricky], 'Open')).toBe(true);
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !existsSync(out)) await new Promise((r) => setTimeout(r, 100));
      expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(tricky);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('relaunchElevatedIfConfigured', () => {
  it('never relaunches a dev (unpackaged) run, an installer --quit, or an already-relaunched copy', () => {
    const base = { exe: 'C:\\app.exe', argv: ['C:\\app.exe'], launch: { cwd: null, tool: null } };
    expect(relaunchElevatedIfConfigured({ ...base, packaged: false, quitFlag: false })).toBe(false);
    expect(relaunchElevatedIfConfigured({ ...base, packaged: true, quitFlag: true })).toBe(false);
    expect(relaunchElevatedIfConfigured({
      ...base, argv: ['C:\\app.exe', '--elevated-relaunch'], packaged: true, quitFlag: false,
    })).toBe(false);
  });
});

describe('isElevated', () => {
  it('reads the integrity level from whoami /groups', () => {
    // Depends on how this suite was started (the app may run as admin), so
    // only check it answers — and caches the answer.
    expect(typeof isElevated()).toBe('boolean');
    expect(isElevated()).toBe(isElevated());
  });
});

describe('waitForPredecessor', () => {
  it('returns at once without --wait-pid or when the pid is gone', () => {
    const t = Date.now();
    waitForPredecessor(['app.exe']);
    waitForPredecessor(['app.exe', '--wait-pid=999999']);
    expect(Date.now() - t).toBeLessThan(1000);
  });
  it('waits until the timeout while the pid is alive', () => {
    const t = Date.now();
    waitForPredecessor(['app.exe', `--wait-pid=${process.pid}`], 500);
    expect(Date.now() - t).toBeGreaterThanOrEqual(450);
  });
  it('an admin copy that has exited but is still held by another program counts as gone', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
    try {
      const t = Date.now();
      waitForPredecessor(['app.exe', '--wait-pid=999999'], 20_000);
      expect(Date.now() - t).toBeLessThan(10_000);
      const t2 = Date.now();
      waitForPredecessor(['app.exe', `--wait-pid=${process.pid}`], 500);
      expect(Date.now() - t2).toBeGreaterThanOrEqual(450);
    } finally {
      kill.mockRestore();
    }
  });
  it('isListed tells a running process from a missing one', () => {
    expect(isListed(process.pid)).toBe(true);
    expect(isListed(999999)).toBe(false);
  });
});

describe('readRunAsAdmin', () => {
  const withRoot = (files: Record<string, string>, fn: (root: string) => void): void => {
    const root = mkdtempSync(join(tmpdir(), 'aie-elev-'));
    try {
      for (const [name, body] of Object.entries(files)) writeFileSync(join(root, name), body);
      fn(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it('reads config.json', () => {
    withRoot({ 'config.json': '{"runAsAdmin":true}' }, (r) => expect(readRunAsAdmin(r)).toBe(true));
    withRoot({ 'config.json': '{"runAsAdmin":false}' }, (r) => expect(readRunAsAdmin(r)).toBe(false));
  });

  it('a missing config.json is a fresh install: not elevated, even with a stray backup', () => {
    withRoot({}, (r) => expect(readRunAsAdmin(r)).toBe(false));
    withRoot({ 'config.json.bak': '{"runAsAdmin":true}' }, (r) => expect(readRunAsAdmin(r)).toBe(false));
  });

  it('answers a damaged config.json from config.json.bak', () => {
    withRoot({ 'config.json': '{"runAsAd', 'config.json.bak': '{"runAsAdmin":true}' }, (r) => expect(readRunAsAdmin(r)).toBe(true));
    withRoot({ 'config.json': 'null', 'config.json.bak': '{"runAsAdmin":true}' }, (r) => expect(readRunAsAdmin(r)).toBe(true));
  });

  it('a config.json that cannot be read right now is not answered from the older backup', () => {
    // A folder in its place reads as an error, as a locked file would.
    withRoot({ 'config.json.bak': '{"runAsAdmin":true}' }, (r) => {
      mkdirSync(join(r, 'config.json'));
      expect(readRunAsAdmin(r)).toBe(false);
    });
  });

  it('reads a config.json written with a UTF-8 BOM (installer)', () => {
    withRoot({ 'config.json': '\uFEFF{"runAsAdmin":true}' }, (r) => expect(readRunAsAdmin(r)).toBe(true));
  });

  it('is false when both are damaged', () => {
    withRoot({ 'config.json': '{', 'config.json.bak': '[' }, (r) => expect(readRunAsAdmin(r)).toBe(false));
  });
});
