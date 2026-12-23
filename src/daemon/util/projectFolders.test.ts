import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isProjectFolder, scanProjectFolders } from './projectFolders.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'aie-projfolders-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('scanProjectFolders', () => {
  it('groups <tool>/<name> folders and measures their contents', async () => {
    mkdirSync(join(root, 'claude', 'app', 'src'), { recursive: true });
    writeFileSync(join(root, 'claude', 'app', 'a.txt'), 'hello');
    writeFileSync(join(root, 'claude', 'app', 'src', 'b.ts'), '12');
    mkdirSync(join(root, 'claude', 'blank'), { recursive: true });
    mkdirSync(join(root, 'codex', 'nested-only', 'x', 'y'), { recursive: true });

    const groups = await scanProjectFolders(root);
    expect(groups.map((g) => g.tool)).toEqual(['claude', 'codex']);
    const claude = groups[0]!.folders;
    expect(claude.map((f) => [f.name, f.files, f.bytes])).toEqual([['app', 2, 7], ['blank', 0, 0]]);
    expect(claude[0]!.path).toBe(join(root, 'claude', 'app'));
    expect(claude[0]!.lastModified).toBeGreaterThan(0);
    // Only empty subfolders inside → still counts as empty.
    expect(groups[1]!.folders[0]).toMatchObject({ name: 'nested-only', files: 0 });
  });

  it('skips app data folders and tools without projects', async () => {
    mkdirSync(join(root, 'sessions', 'abc'), { recursive: true });
    mkdirSync(join(root, 'terminal_logs', 'x'), { recursive: true });
    mkdirSync(join(root, 'gemini'), { recursive: true });
    writeFileSync(join(root, 'usage-snapshot.json'), '{}');
    expect(await scanProjectFolders(root)).toEqual([]);
  });

  it('returns nothing for a missing root', async () => {
    expect(await scanProjectFolders(join(root, 'nope'))).toEqual([]);
  });
});

describe('isProjectFolder', () => {
  it('accepts only <root>/<tool>/<name>', () => {
    expect(isProjectFolder(root, join(root, 'claude', 'app'))).toBe(true);
    expect(isProjectFolder(root, join(root, 'claude'))).toBe(false);
    expect(isProjectFolder(root, join(root, 'claude', 'app', 'src'))).toBe(false);
    expect(isProjectFolder(root, join(root, 'sessions', 'abc'))).toBe(false);
    expect(isProjectFolder(root, join(root, '..', 'claude', 'app'))).toBe(false);
    expect(isProjectFolder(root, 'claude/app')).toBe(false);
  });
});
