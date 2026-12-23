import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync, utimesSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_REMINDER, ensureKoreanAssets } from './cliLanguage.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'aix-lang-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const read = (p: string): string => readFileSync(p, 'utf8');

describe('ensureKoreanAssets', () => {
  it('writes nothing until it is called', () => {
    expect(existsSync(join(root, 'cli-language'))).toBe(false);
  });

  it('creates the settings file and the plugin with the exact contents', () => {
    const a = ensureKoreanAssets(root)!;
    expect(a.claudeSettings).toBe(join(root, 'cli-language', 'claude-korean.json'));
    expect(a.claudePlugin).toBe(join(root, 'cli-language', 'claude-korean-plugin'));
    expect(JSON.parse(read(a.claudeSettings))).toEqual({ language: 'korean' });
    expect(JSON.parse(read(join(a.claudePlugin, '.claude-plugin', 'plugin.json')))).toEqual({
      name: 'ai-explorer-korean', version: '1.0.0', description: 'AI Explorer: answer in Korean',
    });
    const hooksRaw = read(join(a.claudePlugin, 'hooks', 'hooks.json'));
    expect(hooksRaw.charCodeAt(0)).not.toBe(0xfeff);
    const hook = [{ type: 'command', command: `echo "${CLAUDE_REMINDER}"` }];
    expect(JSON.parse(hooksRaw)).toEqual({
      description: 'AI Explorer: answer in Korean',
      hooks: {
        SessionStart: [{ matcher: 'compact', hooks: hook }, { matcher: 'resume', hooks: hook }],
        UserPromptSubmit: [{ hooks: hook }],
      },
    });
    expect(CLAUDE_REMINDER).toMatch(/^[\x20-\x7e]+$/);
    expect(CLAUDE_REMINDER).not.toMatch(/[$`!%"']/);
    expect(existsSync(join(root, 'cli-language', 'claude-korean.json.tmp'))).toBe(false);
  });

  it('a second call rewrites nothing; a changed file is restored', () => {
    const a = ensureKoreanAssets(root)!;
    const files = [a.claudeSettings, join(a.claudePlugin, '.claude-plugin', 'plugin.json'), join(a.claudePlugin, 'hooks', 'hooks.json')];
    const old = new Date(2020, 0, 1);
    for (const f of files) utimesSync(f, old, old);
    ensureKoreanAssets(root);
    for (const f of files) expect(statSync(f).mtimeMs).toBe(old.getTime());

    writeFileSync(a.claudeSettings, '{"language":"english"}');
    ensureKoreanAssets(root);
    expect(JSON.parse(read(a.claudeSettings))).toEqual({ language: 'korean' });
  });

  it('returns null for a path unsafe on a cmd /k line', () => {
    expect(ensureKoreanAssets(join(root, 'a&b'))).toBeNull();
    expect(ensureKoreanAssets(join(root, '100%'))).toBeNull();
    expect(existsSync(join(root, 'a&b'))).toBe(false);
  });

  it('returns null when it cannot write', () => {
    const blocker = join(root, 'file');
    writeFileSync(blocker, 'x');
    expect(ensureKoreanAssets(blocker)).toBeNull();
  });
});
