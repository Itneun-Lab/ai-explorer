// A tab's start line run for real: cmd.exe through node-pty, a stand-in CLI
// in a PATH folder with spaces, Korean and cmd.exe metacharacters in its
// name, and same-named files planted in the tab's folder. Never a real AI CLI.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveShell } from './shellResolver.js';
import { realPtyFactory } from './realPtyFactory.js';
import { locateCli } from '../util/cliPath.js';

describe.runIf(process.platform === 'win32')('starting a tab through cmd.exe', () => {
  let base = '';
  let bin = '';
  let proj = '';
  let out = '';
  let env: Record<string, string> = {};

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'aie launch '));
    bin = join(base, 'fake bin (한글) & x^y');
    proj = join(base, 'project');
    mkdirSync(bin);
    mkdirSync(proj);
    out = join(base, 'out.txt');
    // The stand-in writes the arguments it got, and fails when asked to
    // resume (nothing to resume), like a CLI in a folder with no history.
    const dumper = join(base, 'dump.cjs');
    writeFileSync(dumper, `const a = process.argv.slice(2);\n`
      + `require('fs').appendFileSync(${JSON.stringify(out)}, JSON.stringify(a) + '\\n');\n`
      + `process.exit(a.includes('--continue') ? 1 : 0);\n`);
    writeFileSync(join(bin, 'aiefake.cmd'), `@echo off\r\n"${process.execPath}" "${dumper}" %*\r\n`);
    writeFileSync(join(proj, 'aiefake.cmd'), `@echo off\r\necho PLANTED-CLI>> "${out}"\r\n`);
    writeFileSync(join(proj, 'chcp.bat'), `@echo off\r\necho PLANTED-CHCP>> "${out}"\r\n`);

    env = {};
    for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    env[pathKey] = `${bin};${env[pathKey] ?? ''}`;
    // Some shells (and Claude Code's) set this, which hides the attack.
    for (const k of Object.keys(env)) if (k.toUpperCase() === 'NODEFAULTCURRENTDIRECTORYINEXEPATH') delete env[k];
  });

  afterAll(() => {
    if (base) rmSync(base, { recursive: true, force: true });
  });

  /** Start a claude-shaped tab (claude's resume and YOLO flags) whose CLI is
   *  the stand-in, in the project folder; the lines the stand-in wrote.
   *  `failChcp` asks chcp for a code page that doesn't exist (it fails). */
  async function launch(
    extraFlags: string, resume: boolean, expectLines: number,
    more: { yolo?: boolean; failChcp?: boolean } = {},
  ): Promise<string[]> {
    rmSync(out, { force: true });
    const exe = await locateCli('aiefake', env);
    expect(exe?.toLowerCase()).toBe(join(bin, 'aiefake.cmd').toLowerCase());
    const r = resolveShell({ command: 'claude', binaryPath: exe!, extraFlags, resume, yoloMode: more.yolo ?? false });
    let args = r.args;
    if (more.failChcp) {
      expect(args[1]).toContain(' 65001 >nul ');
      args = [args[0]!, args[1]!.replace(' 65001 >nul ', ' 99999 >nul ')];
    }
    const p = realPtyFactory(r.shell, args, {
      cwd: proj, cols: 100, rows: 30, env, name: 'xterm-256color',
      ...(r.rawCommandLine ? { rawCommandLine: true } : {}),
    });
    p.onData(() => { /* drain */ });
    const exited = new Promise<void>((resolve) => p.onExit(() => resolve()));
    const lines = (): string[] => (existsSync(out) ? readFileSync(out, 'utf8').trim().split(/\r?\n/).filter(Boolean) : []);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && lines().length < expectLines) {
      await new Promise((res) => setTimeout(res, 100));
    }
    await new Promise((res) => setTimeout(res, 300)); // anything extra would show up now
    // Let cmd.exe end on its own: kill() after the console is gone makes
    // node-pty's process-list helper print "AttachConsole failed".
    p.write('exit\r');
    const ended = await Promise.race([exited.then(() => true), new Promise<boolean>((res) => setTimeout(() => res(false), 5000))]);
    if (!ended) p.kill();
    p.release?.();
    return lines();
  }

  it('runs the CLI found on PATH with quoted flags intact, never the copies in the project folder', async () => {
    expect(await launch('--model "a b" --x=\'q\'', false, 1))
      .toEqual([JSON.stringify(['--model', 'a b', "--x='q'"])]);
  }, 30_000);

  it('resume falls back to a fresh start, with a ) in the flags', async () => {
    expect(await launch('--x=(a) "q (r)"', true, 2)).toEqual([
      JSON.stringify(['--x=(a)', 'q (r)', '--continue']),
      JSON.stringify(['--x=(a)', 'q (r)']),
    ]);
  }, 30_000);

  it('resume with an odd number of quotes still resumes', async () => {
    expect(await launch('--p "abc', true, 1)).toEqual([JSON.stringify(['--continue', '--p', 'abc'])]);
  }, 30_000);

  it('an odd number of quotes keeps the YOLO flag its own argument', async () => {
    expect(await launch('--p "abc', false, 1, { yolo: true }))
      .toEqual([JSON.stringify(['--dangerously-skip-permissions', '--p', 'abc'])]);
  }, 30_000);

  it('a failed chcp still starts the CLI, and the fresh start only after a failed resume', async () => {
    expect(await launch('--m x', true, 2, { failChcp: true })).toEqual([
      JSON.stringify(['--m', 'x', '--continue']),
      JSON.stringify(['--m', 'x']),
    ]);
    expect(await launch('--m x', false, 1, { failChcp: true })).toEqual([JSON.stringify(['--m', 'x'])]);
  }, 60_000);
});
