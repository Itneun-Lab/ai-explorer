import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const spawned: Array<{ cmd: string; args: string[]; events: string[] }> = [];
vi.mock('node:child_process', () => ({
  spawn: (cmd: string, args: string[]) => {
    const rec = { cmd, args, events: [] as string[] };
    spawned.push(rec);
    return { unref: () => {}, on: (ev: string) => { rec.events.push(ev); } };
  },
}));

const { openFolder } = await import('./openFolder.js');

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'aie-openfolder-')); spawned.length = 0; });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('openFolder', () => {
  it('opens a folder', () => {
    const dir = join(root, 'proj');
    mkdirSync(dir);
    expect(openFolder(dir)).toEqual({ ok: true });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.args).toEqual([dir]);
  });

  it('listens for a start failure, so a missing Explorer cannot crash the daemon', () => {
    const dir = join(root, 'proj');
    mkdirSync(dir);
    openFolder(dir);
    expect(spawned[0]!.events).toContain('error');
  });

  it('never hands a file to Explorer (it would run it)', () => {
    const file = join(root, 'evil.bat');
    writeFileSync(file, '@echo off');
    expect(openFolder(file)).toEqual({ ok: false, reason: 'not a folder' });
    expect(spawned).toEqual([]);
  });

  it('refuses a missing path', () => {
    expect(openFolder(join(root, 'nope')).ok).toBe(false);
    expect(spawned).toEqual([]);
  });

  it.runIf(process.platform === 'win32')('starts Explorer by its full path, never one found in the current folder', () => {
    const dir = join(root, 'proj');
    mkdirSync(dir);
    openFolder(dir);
    expect(spawned[0]!.cmd.toLowerCase()).toBe(join(process.env['SystemRoot'] || 'C:\\Windows', 'explorer.exe').toLowerCase());
  });
});
