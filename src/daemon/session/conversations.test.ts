import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ClaudeNameGate, claudeProjectSlug, claudeProjectsDir, claudeRecord, codexRecord, codexSessionsDir, managesOwnSession,
} from './conversations.js';
import { versionAtLeast } from '../util/toolVersions.js';

const U = '11111111-2222-4333-8444-555555555555';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-convs-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('where the records are', () => {
  it('claude: CLAUDE_CONFIG_DIR, else ~/.claude', () => {
    expect(claudeProjectsDir({}, 'H')).toBe(join('H', '.claude', 'projects'));
    expect(claudeProjectsDir({ CLAUDE_CONFIG_DIR: 'C:\\cfg' }, 'H')).toBe(join('C:\\cfg', 'projects'));
    expect(claudeProjectsDir({ CLAUDE_CONFIG_DIR: '  ' }, 'H')).toBe(join('H', '.claude', 'projects'));
  });

  it('codex: CODEX_HOME, else ~/.codex', () => {
    expect(codexSessionsDir({}, 'H')).toBe(join('H', '.codex', 'sessions'));
    expect(codexSessionsDir({ CODEX_HOME: 'D:\\cx' }, 'H')).toBe(join('D:\\cx', 'sessions'));
  });

  it('claude folder name: every non-letter, non-digit becomes -', () => {
    expect(claudeProjectSlug('D:\\work\\my-app-web')).toBe('D--work-my-app-web');
    expect(claudeProjectSlug('C:\\Users\\me\\My Project_1.2')).toBe('C--Users-me-My-Project-1-2');
    expect(claudeProjectSlug('D:\\작업\\a')).toBe('D-----a');
    expect(claudeProjectSlug('D:\\work\\proj\\')).toBe('D--work-proj');
    expect(claudeProjectSlug('D:\\')).toBe('D--');
    expect(claudeProjectSlug('D:')).toBe('D--');
  });
});

describe('claudeRecord', () => {
  const cwd = 'D:\\work\\proj';
  it('present in the folder’s own project folder', () => {
    const dir = join(root, claudeProjectSlug(cwd));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${U}.jsonl`), '{}\n');
    expect(claudeRecord(U, cwd, root)).toBe('present');
  });

  it('present under another project folder (a name that breaks the rule)', () => {
    mkdirSync(join(root, 'other'), { recursive: true });
    writeFileSync(join(root, 'other', `${U}.jsonl`), '{}\n');
    expect(claudeRecord(U, cwd, root)).toBe('present');
  });

  it('absent when no folder has it, or there is no projects folder yet', () => {
    mkdirSync(join(root, 'other'), { recursive: true });
    expect(claudeRecord(U, cwd, root)).toBe('absent');
    expect(claudeRecord(U, cwd, join(root, 'missing'))).toBe('absent');
  });

  it('unknown for a malformed id or an unreadable projects folder', () => {
    expect(claudeRecord('x', cwd, root)).toBe('unknown');
    const file = join(root, 'not-a-dir');
    writeFileSync(file, '');
    expect(claudeRecord(U, cwd, file)).toBe('unknown');
  });
});

describe('codexRecord', () => {
  const day = (y: string, m: string, d: string) => {
    const dir = join(root, y, m, d);
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  it('present in any day folder', () => {
    day('2026', '12', '07');
    writeFileSync(join(day('2026', '11', '30'), `rollout-2026-11-30T10-00-00-${U}.jsonl`), '{}\n');
    expect(codexRecord(U, root)).toBe('present');
  });

  it('absent when no file has the id, or there is no sessions folder', () => {
    writeFileSync(join(day('2026', '12', '07'), 'rollout-2026-12-07T10-00-00-99999999-2222-4333-8444-555555555555.jsonl'), '');
    expect(codexRecord(U, root)).toBe('absent');
    expect(codexRecord(U, join(root, 'missing'))).toBe('absent');
  });

  it('unknown for a malformed id or an unreadable sessions folder', () => {
    expect(codexRecord('x', root)).toBe('unknown');
    const file = join(root, 'not-a-dir');
    writeFileSync(file, '');
    expect(codexRecord(U, file)).toBe('unknown');
  });
});

describe('managesOwnSession', () => {
  it('finds claude’s conversation flags as whole words', () => {
    for (const f of ['--continue', '-c', '-r', `--resume ${U}`, '--resume', '--conversation', `--conversation=${U}`, '--session-id=x', '--fork-session', '--model x --continue', '--from-pr 3']) {
      expect(managesOwnSession(f), f).toBe(true);
    }
    for (const f of ['', '--model claude-x', '--verbose', '--cc', '-cx', '--add-dir C:\\-c', '--resumes', '--conversations']) {
      expect(managesOwnSession(f), f).toBe(false);
    }
  });
});

describe('ClaudeNameGate', () => {
  function gate(opts: { known?: string | null; probe?: () => Promise<string | null>; blocked?: boolean; now?: () => number }) {
    let probes = 0;
    const g = new ClaudeNameGate({
      known: () => opts.known ?? null,
      probe: () => { probes++; return (opts.probe ?? (() => Promise.resolve(null)))(); },
      blocked: () => opts.blocked ?? false,
      atLeast: versionAtLeast,
      now: opts.now ?? (() => 0),
    });
    return { g, probes: () => probes };
  }

  it('uses the version the app already read, no probe', () => {
    expect(gate({ known: '2.1.337' }).g.canName()).toBe(true);
    expect(gate({ known: '2.0.73' }).g.canName()).toBe(true);
    const old = gate({ known: '2.0.72' });
    expect(old.g.canName()).toBe(false);
    expect(old.probes()).toBe(0);
  });

  it('unknown: no for now, one background probe answers for the next tab', async () => {
    const t = gate({ probe: () => Promise.resolve('2.1.0') });
    expect(t.g.canName()).toBe(false);
    expect(t.g.canName()).toBe(false);
    expect(t.probes()).toBe(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(t.g.canName()).toBe(true);
    expect(t.probes()).toBe(1);
  });

  it('a failed probe is retried only after a while; none while claude is updating', async () => {
    let now = 0;
    const t = gate({ probe: () => Promise.resolve(null), now: () => now });
    t.g.canName();
    await new Promise((r) => setTimeout(r, 0));
    t.g.canName();
    expect(t.probes()).toBe(1);
    now = 31 * 60 * 1000;
    t.g.canName();
    expect(t.probes()).toBe(2);
    const b = gate({ blocked: true });
    expect(b.g.canName()).toBe(false);
    expect(b.probes()).toBe(0);
  });
});
