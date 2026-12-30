import { mkdirSync, mkdtempSync, promises as fs, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RulesPaths } from '../util/agentRules.js';
import { CODEX_HANDOFF_INSTRUCTIONS, codexReadsHandoff, hasDeveloperInstructions } from './handoffStart.js';

let root: string;
let paths: RulesPaths;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aie-handoff-'));
  paths = {
    home: root, claudeDir: join(root, '.claude'), codexDir: join(root, '.codex'),
    geminiDir: join(root, '.gemini'), opencodeDir: join(root, 'oc'),
  } as RulesPaths;
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

const installSkill = (): void => {
  const d = join(root, '.agents', 'skills', 'ai-explorer', 'skills', 'handoff');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'SKILL.md'), 'x');
};
const config = (text: string): void => {
  mkdirSync(paths.codexDir, { recursive: true });
  writeFileSync(join(paths.codexDir, 'config.toml'), text);
};

describe('CODEX_HANDOFF_INSTRUCTIONS', () => {
  it('is safe inside double quotes on a cmd.exe line', () => {
    expect(CODEX_HANDOFF_INSTRUCTIONS).toMatch(/^[\x20-\x7e]+$/);
    expect(CODEX_HANDOFF_INSTRUCTIONS).not.toMatch(/["%!\\^&|<>`$()]/);
  });
});

describe('hasDeveloperInstructions', () => {
  it('finds a top-level key only', () => {
    expect(hasDeveloperInstructions('model = "x"\r\ndeveloper_instructions = "hi"\r\n')).toBe(true);
    expect(hasDeveloperInstructions('"developer_instructions"="""\nhi"""')).toBe(true);
    expect(hasDeveloperInstructions('# developer_instructions = "hi"\nmodel = "x"')).toBe(false);
    expect(hasDeveloperInstructions('[profiles.a]\ndeveloper_instructions = "hi"')).toBe(false);
    expect(hasDeveloperInstructions('')).toBe(false);
  });
});

describe('codexReadsHandoff', () => {
  it('needs the skill installed for codex', () => {
    expect(codexReadsHandoff(paths, false)).toBe(false);
    expect(codexReadsHandoff(paths, true)).toBe(false);
    installSkill();
    expect(codexReadsHandoff(paths, false)).toBe(true); // no config.toml
  });

  it("leaves the user's own developer_instructions, unless the launch replaces them anyway", () => {
    installSkill();
    config('model = "x"\n');
    expect(codexReadsHandoff(paths, false)).toBe(true);
    config('developer_instructions = "mine"\n');
    expect(codexReadsHandoff(paths, false)).toBe(false);
    expect(codexReadsHandoff(paths, true)).toBe(true);
  });

  it('leaves codex alone when its config cannot be read', () => {
    installSkill();
    mkdirSync(join(paths.codexDir, 'config.toml'), { recursive: true });
    expect(codexReadsHandoff(paths, false)).toBe(false);
  });
});
