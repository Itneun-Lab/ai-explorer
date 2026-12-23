import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { system32 } from '../../../daemon/util/systemRoot';
import {
  backupInstall, findInstallScript, installInProgress, isInstalledCopy, prepareInstall, SKIP_UPDATE_FLAG, startInstallScript,
  updateToInstall,
} from './install';
import { UpdateStore, type UpdateState } from './store';

describe('updateToInstall', () => {
  const pending = { version: '3.5.79', sha256: 'a'.repeat(64), pageUrl: '' };
  const ask = (state: UpdateState, o: { auto?: boolean; elevated?: boolean; app?: string; argv?: string[] } = {}) => updateToInstall({
    state, appVersion: o.app ?? '3.5.78', argv: o.argv ?? [], autoInstall: o.auto ?? true, elevated: () => o.elevated ?? false,
  })?.version ?? null;

  it('installs a newer downloaded version at the start', () => {
    expect(ask({ pending })).toBe('3.5.79');
    expect(ask({})).toBeNull();
    expect(ask({ pending }, { app: '3.5.79' })).toBeNull();
    expect(ask({ pending }, { app: '3.6.0' })).toBeNull();
  });
  it('tries a version by itself only once', () => {
    expect(ask({ pending, attempted: '3.5.79' })).toBeNull();
    expect(ask({ pending, attempted: '3.5.78' })).toBe('3.5.79');
    expect(ask({ pending, attempted: '3.5.79', requested: '3.5.79' })).toBe('3.5.79');
  });
  it('never in the copy started after an install that could not begin', () => {
    expect(ask({ pending, requested: '3.5.79' }, { argv: ['app.exe', SKIP_UPDATE_FLAG] })).toBeNull();
  });
  it('option off or an admin copy: only when asked for', () => {
    expect(ask({ pending }, { auto: false })).toBeNull();
    expect(ask({ pending }, { elevated: true })).toBeNull();
    expect(ask({ pending, requested: '3.5.79' }, { auto: false, elevated: true })).toBe('3.5.79');
    expect(ask({ pending, requested: '3.5.77' }, { auto: false })).toBeNull();
  });
});

describe('prepareInstall', () => {
  it('does not begin when the attempt cannot be recorded', async () => {
    const base = mkdtempSync(join(tmpdir(), 'aie-prep-'));
    try {
      writeFileSync(join(base, 'updates'), 'a file where the folder should be');
      const steps: string[] = [];
      expect(await prepareInstall({
        store: new UpdateStore(join(base, 'updates')), update: { version: '3.5.79', sha256: 'a'.repeat(64), pageUrl: '' },
        exe: join(base, 'AI Explorer.exe'), launchArgs: [], onStep: (s) => steps.push(s),
      })).toBe(false);
      expect(steps).toEqual([]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

/**
 * The real script with a pretend installer and app: one small program,
 * compiled here in two versions. As "AIExplorer-Setup-*" it does what
 * mode.txt in its folder says; as "AI Explorer.exe" it notes that it ran.
 */
const PROGRAM = `
using System; using System.IO; using System.Reflection; using System.Diagnostics;
[assembly: AssemblyInformationalVersion("VERSION.0")]
static class P {
  static int Main(string[] a) {
    string me = Process.GetCurrentProcess().MainModule.FileName;
    string home = Path.GetDirectoryName(me);
    if (!Path.GetFileName(me).StartsWith("AIExplorer-Setup")) {
      File.WriteAllText(Path.Combine(home, "ran.txt"), "VERSION|" + string.Join("|", a) + "|"
        + (Environment.GetEnvironmentVariable("AIE_UPDATE_DIR") ?? Environment.GetEnvironmentVariable("AIE_START_ARGS") ?? "clean"));
      return 0;
    }
    string app = File.ReadAllText(Path.Combine(home, "target.txt"));
    string mode = File.ReadAllText(Path.Combine(home, "mode.txt"));
    if (mode == "nothing") return 0;
    File.WriteAllText(Path.Combine(app, "resources", "app.asar"), "new");
    File.Delete(Path.Combine(app, "old-only.txt"));
    if (mode == "fail") {
      File.Delete(Path.Combine(app, "AI Explorer.exe"));
      Microsoft.Win32.Registry.CurrentUser.DeleteSubKeyTree(File.ReadAllText(Path.Combine(home, "regkey.txt")));
      return 5;
    }
    File.Copy(Path.Combine(home, "new-app.exe"), Path.Combine(app, "AI Explorer.exe"), true);
    return 0;
  }
}`;

const REG = system32('reg.exe');

describe.runIf(process.platform === 'win32')('install-update.ps1', () => {
  let root: string;
  const keys: string[] = [];

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "aie upd 한글 it's "));
    const csc = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    for (const v of ['3.0.1', '3.0.2']) {
      writeFileSync(join(root, `${v}.cs`), PROGRAM.replaceAll('VERSION', v));
      execFileSync(csc, ['/nologo', '/target:winexe', `/out:${join(root, `${v}.exe`)}`, join(root, `${v}.cs`)], { windowsHide: true });
    }
  }, 60_000);

  afterAll(async () => {
    for (const k of keys) spawnSync(REG, ['delete', k, '/f'], { windowsHide: true });
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  });

  async function scenario(name: string, mode: string, o: { sha?: string; pid?: number; during?: (dir: string) => Promise<void> } = {}) {
    const app = join(root, name, 'AI 탐색기');
    const dir = join(root, name, 'updates');
    mkdirSync(join(app, 'resources'), { recursive: true });
    mkdirSync(dir, { recursive: true });
    const exe = join(app, 'AI Explorer.exe');
    copyFileSync(join(root, '3.0.1.exe'), exe);
    writeFileSync(join(app, 'resources', 'app.asar'), 'old');
    writeFileSync(join(app, 'old-only.txt'), 'keep');
    const setup = join(dir, 'AIExplorer-Setup-3.0.2-x64.exe');
    copyFileSync(join(root, '3.0.2.exe'), setup);
    copyFileSync(join(root, '3.0.2.exe'), join(dir, 'new-app.exe'));
    writeFileSync(join(dir, 'target.txt'), app);
    writeFileSync(join(dir, 'mode.txt'), mode);
    const sub = `Software\\AIExplorerTest-${process.pid}-${name}`;
    const key = `HKEY_CURRENT_USER\\${sub}`;
    keys.push(key);
    writeFileSync(join(dir, 'regkey.txt'), sub);
    spawnSync(REG, ['add', key, '/v', 'InstallLocation', '/d', `${app}\\`, '/f'], { windowsHide: true });

    expect(await isInstalledCopy(exe, key)).toBe(true);
    expect(await isInstalledCopy(join(dir, 'AI Explorer.exe'), key)).toBe(false);
    expect(await backupInstall(app, dir)).toBe(true);
    const script = findInstallScript();
    expect(script).not.toBeNull();
    expect(startInstallScript(script!, {
      dir, setup, version: '3.0.2', appDir: app, pid: o.pid ?? 999_999,
      sha256: o.sha ?? createHash('sha256').update(readFileSync(setup)).digest('hex'),
      launchArgs: ['--cwd', 'D:\\내 폴더\\', '--tool', 'claude'], keys: [key], shortcuts: false,
    })).toBe(true);
    await o.during?.(dir);
    const ran = join(app, 'ran.txt');
    const end = Date.now() + 45_000;
    while (!existsSync(ran) && Date.now() < end) await new Promise((r) => { setTimeout(r, 100); });
    await new Promise((r) => { setTimeout(r, 300); });
    return {
      dir, app, ran: readFileSync(ran, 'utf8'),
      result: JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) as Record<string, unknown>,
      asar: readFileSync(join(app, 'resources', 'app.asar'), 'utf8'),
      oldOnly: existsSync(join(app, 'old-only.txt')),
      key: spawnSync(REG, ['query', key, '/v', 'InstallLocation'], { windowsHide: true }).status === 0,
    };
  }

  const ARGS = '--cwd|D:\\내 폴더\\|--tool|claude|clean';

  it.concurrent('installs, then starts the new version with the arguments it was given', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { windowsHide: true });
    let locked = false;
    let untouched = false;
    const r = await scenario('ok', 'ok', {
      pid: child.pid!,
      during: async (dir) => {
        while (child.exitCode === null && !locked) {
          locked = installInProgress(dir);
          await new Promise((r) => { setTimeout(r, 50); });
        }
        // The script is at work, and leaves the files alone while the app runs.
        await new Promise((r) => { setTimeout(r, 500); });
        untouched = !existsSync(join(dir, 'result.json'));
        child.kill();
      },
    });
    expect(locked).toBe(true);
    expect(untouched).toBe(true);
    expect(r.result).toEqual({ version: '3.0.2', ok: true, stage: 'done', exitCode: 0, restored: true });
    expect(r.ran).toBe(`3.0.2|${ARGS}`);
    expect(r).toMatchObject({ asar: 'new', oldOnly: false, key: true });
    expect(existsSync(join(r.dir, 'backup'))).toBe(false);
    expect(installInProgress(r.dir)).toBe(false);
  }, 60_000);

  it.concurrent('puts everything back when Setup fails half-way', async () => {
    const r = await scenario('fail', 'fail');
    expect(r.result).toEqual({ version: '3.0.2', ok: false, stage: 'setup', exitCode: 5, restored: true });
    expect(r.ran).toBe(`3.0.1|${ARGS}`);
    expect(r).toMatchObject({ asar: 'old', oldOnly: true, key: true });
  }, 60_000);

  it.concurrent('does not believe exit code 0 alone', async () => {
    const r = await scenario('nothing', 'nothing');
    expect(r.result).toMatchObject({ ok: false, stage: 'verify', exitCode: 0, restored: true });
    expect(r.ran).toBe(`3.0.1|${ARGS}`);
  }, 60_000);

  it.concurrent('never runs a file with another hash', async () => {
    const r = await scenario('hash', 'ok', { sha: 'a'.repeat(64) });
    expect(r.result).toMatchObject({ ok: false, stage: 'hash', exitCode: null, restored: true });
    expect(r).toMatchObject({ asar: 'old', oldOnly: true, ran: `3.0.1|${ARGS}` });
  }, 60_000);

  it('a lock file nobody holds is no install', () => {
    const dir = join(root, 'lock');
    mkdirSync(dir);
    expect(installInProgress(dir)).toBe(false);
    writeFileSync(join(dir, 'installing.lock'), '');
    expect(installInProgress(dir)).toBe(false);
  });
});
