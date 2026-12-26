import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateView } from '../../shared/updateView';
import type { Fetch } from './download';
import { updateSource } from './release';
import { UpdateStore } from './store';
import { Updater, type UpdaterDeps } from './updater';

const BODY = Buffer.from('installer bytes');
const SHA = createHash('sha256').update(BODY).digest('hex');
const DL = 'https://github.com/Itneun-Lab/ai-explorer/releases/download/v3.5.79/';
const NAME = 'AIExplorer-Setup-3.5.79-x64.exe';

let dir: string;
let store: UpdateStore;
let calls: string[];
/** What the pretend GitHub offers. */
let gh: { version: string | null; sha: string; body: Buffer; down: boolean };

const fetchFn: Fetch = async (url) => {
  calls.push(url);
  if (gh.down) throw new Error('offline');
  if (url.startsWith('https://api.github.com/')) {
    if (!gh.version) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify({
      tag_name: `v${gh.version}`, assets: [
        { name: NAME, browser_download_url: DL + NAME, size: BODY.length },
        { name: `${NAME}.sha256`, browser_download_url: `${DL}${NAME}.sha256`, size: 98 },
      ],
    }));
  }
  if (url.endsWith('.sha256')) return new Response(`${gh.sha}  ${NAME}\n`);
  return new Response(new Uint8Array(gh.body));
};

function make(over: Partial<UpdaterDeps> = {}): { u: Updater; seen: UpdateView[] } {
  const seen: UpdateView[] = [];
  const u = new Updater({
    store, source: updateSource({}), fetchFn, appVersion: '3.5.78',
    canInstall: async () => true, autoCheck: () => true, onChange: (v) => seen.push(v), ...over,
  });
  return { u, seen };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aie-upd-'));
  store = new UpdateStore(dir);
  calls = [];
  gh = { version: '3.5.79', sha: SHA, body: BODY, down: false };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('Updater.check', () => {
  it('downloads a newer version and offers it', async () => {
    const { u, seen } = make();
    expect(await u.check()).toBe('newer');
    expect(seen.map((v) => v.phase)).toEqual(['downloading', 'ready']);
    expect(u.view).toMatchObject({ version: '3.5.79', onNextStart: true });
    expect(store.read().pending).toMatchObject({ version: '3.5.79', sha256: SHA });
    expect(existsSync(store.installerPath('3.5.79'))).toBe(true);
  });

  it('does not download the same version twice', async () => {
    const { u } = make();
    await u.check();
    calls = [];
    expect(await u.check()).toBe('newer');
    expect(calls.some((c) => c.endsWith('.exe'))).toBe(false);
  });

  it('keeps nothing when the hash is wrong', async () => {
    gh.sha = 'b'.repeat(64);
    const { u } = make();
    expect(await u.check()).toBe('error');
    expect(u.view.phase).toBe('none');
    expect(store.read().pending).toBeUndefined();
    expect(readdirSync(dir).filter((n) => n.includes('Setup'))).toEqual([]);
  });

  it('only points to the page for a copy Setup did not install', async () => {
    const { u } = make({ canInstall: async () => false });
    expect(await u.check()).toBe('newer');
    expect(u.view.phase).toBe('page');
    expect(calls.some((c) => c.endsWith('.exe'))).toBe(false);
  });

  it('nothing published, or nothing newer: current', async () => {
    gh.version = null;
    expect(await make().u.check()).toBe('current');
    gh.version = '3.5.79';
    expect(await make({ appVersion: '3.5.79' }).u.check()).toBe('current');
  });

  it('drops a downloaded version that was withdrawn', async () => {
    const { u } = make();
    await u.check();
    gh.version = null;
    await u.check();
    expect(u.view.phase).toBe('none');
    expect(store.read().pending).toBeUndefined();
  });

  it('offline: an error, and what was ready stays ready', async () => {
    const { u } = make();
    await u.check();
    gh.down = true;
    expect(await u.check()).toBe('error');
    expect(u.view.phase).toBe('ready');
  });
});

describe('Updater after an install', () => {
  const pending = { version: '3.5.79', sha256: SHA, pageUrl: '' };
  const result = (r: object): void => writeFileSync(join(dir, 'result.json'), JSON.stringify(r));

  it('says so once and cleans up', () => {
    store.write({ pending, attempted: '3.5.79' });
    result({ version: '3.5.79', ok: true, stage: 'done', exitCode: 0, restored: true });
    expect(make({ appVersion: '3.5.79' }).u.view).toMatchObject({ phase: 'none', updatedTo: '3.5.79' });
    expect(store.read()).toEqual({});
    expect(make({ appVersion: '3.5.79' }).u.view.updatedTo).toBeNull();
  });

  it('a failure is shown, and a check does not hide it', async () => {
    store.write({ pending, attempted: '3.5.79' });
    writeFileSync(store.installerPath('3.5.79'), BODY);
    result({ version: '3.5.79', ok: false, stage: 'setup', exitCode: 5, restored: true });
    const { u } = make();
    expect(u.view).toMatchObject({ phase: 'failed', version: '3.5.79', onNextStart: false, restored: true });
    await u.check();
    expect(u.view.phase).toBe('failed');
    // The start after that: still offered, never by itself.
    expect(make().u.view).toMatchObject({ phase: 'ready', onNextStart: false });
  });

  it('keeps the backup and keeps saying so while the previous version is not whole', () => {
    store.write({ pending, attempted: '3.5.79' });
    writeFileSync(store.installerPath('3.5.79'), BODY);
    mkdirSync(join(dir, 'backup'));
    result({ version: '3.5.79', ok: false, stage: 'setup', exitCode: null, restored: false });
    expect(make().u.view).toMatchObject({ phase: 'failed', restored: false });
    expect(make().u.view).toMatchObject({ phase: 'failed', restored: false });
    expect(existsSync(join(dir, 'backup'))).toBe(true);
  });

  it('a new file for the failed version is worth another try', async () => {
    store.write({ pending: { ...pending, sha256: 'c'.repeat(64) }, attempted: '3.5.79' });
    writeFileSync(store.installerPath('3.5.79'), 'old');
    const { u } = make();
    await u.check();
    expect(u.view).toMatchObject({ phase: 'ready', onNextStart: true });
    expect(store.read().attempted).toBeUndefined();
  });
});

describe('Updater.start', () => {
  const H = 3600_000;
  it('checks a minute after the start, then daily; hourly at most when offline', async () => {
    vi.useFakeTimers();
    gh.version = null;
    const { u } = make();
    const asked = (): number => { const n = calls.length; calls = []; return n; };
    u.start();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(asked()).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(asked()).toBe(1);
    await vi.advanceTimersByTimeAsync(23 * H);
    expect(asked()).toBe(0);
    gh.down = true;
    await vi.advanceTimersByTimeAsync(4 * H);
    const n = asked();
    expect(n).toBeGreaterThanOrEqual(2);
    expect(n).toBeLessThanOrEqual(4);
    u.stop();
    await vi.advanceTimersByTimeAsync(48 * H);
    expect(asked()).toBe(0);
  });

  it('never by itself when the option is off', async () => {
    vi.useFakeTimers();
    const { u } = make({ autoCheck: () => false });
    u.start();
    await vi.advanceTimersByTimeAsync(48 * H);
    expect(calls).toEqual([]);
    u.stop();
  });
});

describe('a download that fails', () => {
  const H = 3600_000;
  it('is tried again after an hour, not a day, then less and less often', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    gh.sha = 'b'.repeat(64);
    const { u } = make();
    /** Time passes, but not during a check (its file writes are real). */
    const pass = async (ms: number): Promise<void> => {
      for (let t = 0; t < ms; t += 60_000) {
        vi.advanceTimersByTime(60_000);
        while ((u as unknown as { running: unknown }).running) await new Promise((r) => setImmediate(r));
      }
    };
    const downloads = (): number => { const n = calls.filter((c) => c.endsWith('.exe')).length; calls = []; return n; };
    u.start();
    await pass(2 * 60_000);
    expect(downloads()).toBe(1);
    expect(store.read().lastCheckAt).toBeUndefined();
    await pass(1.5 * H);
    expect(downloads()).toBe(1);
    await pass(22 * H);          // 2, 4, 8 hours apart
    expect(downloads()).toBe(3);
    u.stop();
  });

  it('counts as a check once it worked', async () => {
    const { u } = make();
    await u.check();
    expect(store.read().lastCheckAt).toBeGreaterThan(0);
  });
});
