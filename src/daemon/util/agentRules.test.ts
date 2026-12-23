import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BACKUP_KEEP, INSTRUCTION_TOOLS, listAllRulesFiles, listRulesFiles, MAX_EDIT_BYTES, readRulesDoc, saveRulesDoc, type RulesPaths,
} from './agentRules.js';

let root: string;
let paths: RulesPaths;
let backupDir: string;
const now = new Date(2026, 10, 30, 17, 0, 0);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aie-rules-'));
  paths = {
    home: root,
    claudeDir: join(root, '.claude'),
    codexDir: join(root, '.codex'),
    geminiDir: join(root, '.gemini'),
    opencodeDir: join(root, '.config', 'opencode'),
  };
  backupDir = join(root, 'app', 'backups', 'agent-rules');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const put = (p: string, data: string | Buffer): void => {
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, data);
};
const ids = (tool: Parameters<typeof listRulesFiles>[0]): string[] => listRulesFiles(tool, paths).map((r) => r.id);

describe('listRulesFiles', () => {
  it('lists the main file even when absent, and never creates anything', () => {
    const rows = listRulesFiles('claude', paths);
    expect(rows).toEqual([{
      id: 'main', path: join(paths.claudeDir, 'CLAUDE.md'), exists: false, size: null, mtimeMs: null, active: false,
    }]);
    expect(existsSync(paths.claudeDir)).toBe(false);
  });

  it('codex: a non-empty AGENTS.override.md replaces AGENTS.md, an empty one does not', () => {
    put(join(paths.codexDir, 'AGENTS.md'), 'main');
    expect(ids('codex')).toEqual(['main']);
    put(join(paths.codexDir, 'AGENTS.override.md'), '');
    let rows = listRulesFiles('codex', paths);
    expect(rows.find((r) => r.id === 'main')).toMatchObject({ active: true });
    expect(rows.find((r) => r.id === 'override')).toMatchObject({ active: false });
    put(join(paths.codexDir, 'AGENTS.override.md'), 'override');
    rows = listRulesFiles('codex', paths);
    expect(rows.find((r) => r.id === 'main')).toMatchObject({ active: false, shadowedBy: 'override' });
    expect(rows.find((r) => r.id === 'override')).toMatchObject({ active: true });
  });

  it('agy: GEMINI.md is main, the other global rule files show up when present', () => {
    expect(ids('agy')).toEqual(['main']);
    put(join(paths.geminiDir, 'config', 'AGENTS.md'), 'x');
    expect(ids('agy')).toEqual(['main', 'config-agents']);
  });

  it('lists claude, codex and agy only — OpenCode files are not offered', () => {
    put(join(paths.opencodeDir, 'AGENTS.md'), 'oc');
    expect(Object.keys(listAllRulesFiles(paths))).toEqual(['claude', 'codex', 'agy']);
    expect([...INSTRUCTION_TOOLS]).toEqual(['claude', 'codex', 'agy']);
  });
});

describe('readRulesDoc', () => {
  it('returns LF text without the BOM and the hash of the raw bytes', () => {
    put(join(paths.claudeDir, 'CLAUDE.md'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a\r\nb')]));
    const doc = readRulesDoc('claude', 'main', paths)!;
    expect(doc).toMatchObject({ exists: true, content: 'a\nb', editable: true });
    expect(doc.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('absent main file is editable (creatable); unknown id is null', () => {
    expect(readRulesDoc('codex', 'main', paths)).toMatchObject({ exists: false, content: null, hash: null, editable: true, creatable: true });
    expect(readRulesDoc('codex', 'nope', paths)).toBeNull();
  });

  it('non-UTF-8 (CP949, UTF-16) and oversized files are open-only', () => {
    put(join(paths.claudeDir, 'CLAUDE.md'), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb])); // "한글" in CP949
    expect(readRulesDoc('claude', 'main', paths)).toMatchObject({ editable: false, reason: 'not-utf8', content: null });
    put(join(paths.claudeDir, 'CLAUDE.md'), Buffer.from([0xff, 0xfe, 0x41, 0x00]));
    expect(readRulesDoc('claude', 'main', paths)).toMatchObject({ editable: false, reason: 'not-utf8' });
    put(join(paths.claudeDir, 'CLAUDE.md'), 'x'.repeat(MAX_EDIT_BYTES + 1));
    expect(readRulesDoc('claude', 'main', paths)).toMatchObject({ editable: false, reason: 'too-large' });
  });
});

describe('saveRulesDoc', () => {
  const file = (): string => join(paths.claudeDir, 'CLAUDE.md');
  const save = (content: string, baseHash: string | null, id = 'main', tool: 'claude' | 'codex' = 'claude') =>
    saveRulesDoc(tool, id, content, baseHash, { paths, backupDir, now });

  it('keeps CRLF, the BOM and a missing trailing newline', () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    put(file(), Buffer.concat([bom, Buffer.from('# 지침\r\n- 하나\r\n- 둘')]));
    const doc = readRulesDoc('claude', 'main', paths)!;
    const r = save(doc.content!.replace('둘', '셋'), doc.hash);
    expect(r.ok).toBe(true);
    expect(readFileSync(file())).toEqual(Buffer.concat([bom, Buffer.from('# 지침\r\n- 하나\r\n- 셋')]));
  });

  it('saving unchanged text writes nothing and makes no backup', () => {
    put(file(), 'a\r\nb\r\n');
    const doc = readRulesDoc('claude', 'main', paths)!;
    expect(save(doc.content!, doc.hash).ok).toBe(true);
    expect(readFileSync(file(), 'utf8')).toBe('a\r\nb\r\n');
    expect(existsSync(backupDir)).toBe(false);
  });

  it('refuses when the file changed on disk since it was loaded', () => {
    put(file(), 'v1');
    const doc = readRulesDoc('claude', 'main', paths)!;
    put(file(), 'v2 (edited elsewhere)');
    expect(save('mine', doc.hash)).toEqual({ ok: false, error: 'changed' });
    expect(readFileSync(file(), 'utf8')).toBe('v2 (edited elsewhere)');
  });

  it('refuses when the file appeared after an absent load', () => {
    put(file(), 'appeared');
    expect(save('mine', null)).toEqual({ ok: false, error: 'changed' });
  });

  it('backs up the previous content and keeps only the newest copies', () => {
    put(file(), 'v0');
    for (let i = 1; i <= BACKUP_KEEP + 3; i++) {
      const doc = readRulesDoc('claude', 'main', paths)!;
      const r = saveRulesDoc('claude', 'main', `v${i}`, doc.hash, { paths, backupDir, now: new Date(now.getTime() + i * 1000) });
      expect(r.ok).toBe(true);
    }
    const backups = readdirSync(backupDir).sort();
    expect(backups).toHaveLength(BACKUP_KEEP);
    expect(backups.every((n) => n.startsWith('claude-main-') && n.endsWith('-CLAUDE.md'))).toBe(true);
    expect(readFileSync(join(backupDir, backups[backups.length - 1]!), 'utf8')).toBe(`v${BACKUP_KEEP + 2}`);
    expect(readFileSync(file(), 'utf8')).toBe(`v${BACKUP_KEEP + 3}`);
  });

  it('creates an absent main file (and its folder) only for non-empty text', () => {
    expect(save('   \n', null, 'main', 'codex').ok).toBe(true);
    expect(existsSync(paths.codexDir)).toBe(false);
    expect(save('# 공통\n', null, 'main', 'codex').ok).toBe(true);
    expect(readFileSync(join(paths.codexDir, 'AGENTS.md'), 'utf8')).toBe('# 공통\n');
  });

  it('never creates an absent secondary file', () => {
    expect(save('x', null, 'override', 'codex')).toEqual({ ok: false, error: 'cannot-create' });
    expect(existsSync(join(paths.codexDir, 'AGENTS.override.md'))).toBe(false);
  });

  it('refuses to write over a non-UTF-8 file', () => {
    put(file(), Buffer.from([0xc7, 0xd1]));
    const doc = readRulesDoc('claude', 'main', paths)!;
    expect(save('x', doc.hash)).toMatchObject({ ok: false, error: 'not-editable', reason: 'not-utf8' });
    expect(readFileSync(file())).toEqual(Buffer.from([0xc7, 0xd1]));
  });

  it('writes through a hard link so both names keep the same content', () => {
    put(file(), 'shared');
    const other = join(root, 'linked.md');
    linkSync(file(), other);
    const doc = readRulesDoc('claude', 'main', paths)!;
    expect(save('updated', doc.hash).ok).toBe(true);
    expect(readFileSync(other, 'utf8')).toBe('updated');
  });

  it('rejects oversized text', () => {
    expect(save('x'.repeat(MAX_EDIT_BYTES + 1), null)).toEqual({ ok: false, error: 'too-large' });
  });
});
