import { describe, expect, it } from 'vitest';
import type { AgentRulesTool } from './api/types';
import { hasPreset, presetBlock, presetState, presetsFor, withPreset } from './rulesPreset';
import commonMd from './rulesPresets/preset-common.md?raw';
import claudeMd from './rulesPresets/preset-claude.md?raw';
import codexMd from './rulesPresets/preset-codex.md?raw';
import agyMd from './rulesPresets/preset-agy.md?raw';

const TOOLS: readonly AgentRulesTool[] = ['claude', 'codex', 'agy'];
const SECTIONS: Record<AgentRulesTool, string> = { claude: claudeMd, codex: codexMd, agy: agyMd };
const norm = (s: string): string => s.replace(/\r\n/g, '\n').trim();

const P = presetsFor('claude')[0]!;
const BLOCK = presetBlock(P);

describe('presetsFor', () => {
  it('starts with 추천 지침 1, whose heading carries its name, for every tool', () => {
    for (const t of TOOLS) {
      const p = presetsFor(t)[0]!;
      expect(p.name).toBe('추천 지침 1');
      expect(p.heading).toBe('## 추천 지침 1');
    }
  });

  it('has unique ids and headings, and bodies without CR', () => {
    for (const t of TOOLS) {
      const list = presetsFor(t);
      expect(new Set(list.map((p) => p.id)).size).toBe(list.length);
      expect(new Set(list.map((p) => p.heading)).size).toBe(list.length);
      for (const p of list) {
        expect(p.body.includes('\r')).toBe(false);
        expect(p.heading.startsWith('## ')).toBe(true);
      }
    }
  });

  it('추천 지침 1 begins with the Korean output rule', () => {
    expect(P.body.startsWith('### 출력\n\n사용자에게 보이는 모든 출력')).toBe(true);
  });

  it('asks for one task per session and a handoff memo, in every CLI section too', () => {
    for (const t of TOOLS) {
      const body = presetsFor(t)[0]!.body;
      expect(body).toContain('### 세션은 작업 하나');
      expect(body).toContain('docs/handoff.md');
      expect(body).toMatch(/### 컨텍스트 \(/);
    }
  });

  it("each tool's block holds the common text and only its own CLI section", () => {
    for (const t of TOOLS) {
      const block = presetBlock(presetsFor(t)[0]!);
      expect(block).toContain(norm(commonMd));
      expect(block).toContain(norm(SECTIONS[t]));
      expect(block.endsWith(`${norm(SECTIONS[t])}\n`)).toBe(true);
      for (const other of TOOLS) {
        if (other !== t) expect(block).not.toContain(norm(SECTIONS[other]));
      }
    }
  });

  it('keeps the block layout: heading, blank line, common, blank line, section', () => {
    const p = presetsFor('codex')[0]!;
    expect(presetBlock(p)).toBe(`## 추천 지침 1\n\n${norm(commonMd)}\n\n${norm(codexMd)}\n`);
  });

  it('summary names the CLI the section is about', () => {
    expect(presetsFor('claude')[0]!.summary).toContain('Claude Code 모델 사용');
    expect(presetsFor('codex')[0]!.summary).not.toContain('Claude Code');
  });
});

describe('withPreset', () => {
  it('fills an empty editor with the block alone', () => {
    expect(withPreset('', P)).toBe(BLOCK);
    expect(withPreset('  \n\n', P)).toBe(BLOCK);
  });

  it('adds the block after existing text, one blank line apart', () => {
    expect(withPreset('# 내 지침\n- 하나\n', P)).toBe(`# 내 지침\n- 하나\n\n${BLOCK}`);
    expect(withPreset('# 내 지침\n\n\n', P)).toBe(`# 내 지침\n\n${BLOCK}`);
  });

  it('leaves text that already has the block alone', () => {
    const once = withPreset('# 내 지침\n', P);
    expect(withPreset(once, P)).toBe(once);
  });

  it('replaces an old common-only block (same heading) in place, for any tool', () => {
    const old = `## 추천 지침 1\n\n${norm(commonMd)}\n`;
    for (const t of TOOLS) {
      const p = presetsFor(t)[0]!;
      expect(hasPreset(old, p)).toBe(true);
      expect(presetState(old, p)).toBe('old');
      const mine = `# 내 지침\n- 하나\n\n${old}\n## 다른 규칙\n- 둘\n`;
      const next = withPreset(mine, p);
      expect(next).toBe(`# 내 지침\n- 하나\n\n${presetBlock(p)}\n## 다른 규칙\n- 둘\n`);
      expect(presetState(next, p)).toBe('same');
      expect(withPreset(next, p)).toBe(next);
    }
  });

  it('tells absent, current and old apart', () => {
    expect(presetState('# 내 지침\n', P)).toBe('absent');
    expect(presetState(withPreset('# 내 지침\n', P), P)).toBe('same');
    expect(presetState(`${P.heading}\n\n예전 내용\n`, P)).toBe('old');
  });

  it('replaces an old block at the end of the file', () => {
    expect(withPreset(`앞\n\n${P.heading}\n\n예전 내용\n`, P)).toBe(`앞\n\n${BLOCK}`);
  });

  it('keeps the existing text byte for byte', () => {
    const mine = '첫 줄\n  들여쓴 줄\n\n마지막 줄';
    expect(withPreset(mine, P).startsWith(`${mine}\n\n`)).toBe(true);
  });
});

describe('hasPreset', () => {
  it('finds the heading only on a line of its own', () => {
    expect(hasPreset(`앞\n  ${P.heading}  \n뒤`, P)).toBe(true);
    expect(hasPreset(`글 속의 ${P.heading} 언급`, P)).toBe(false);
    expect(hasPreset('', P)).toBe(false);
  });

  it('does not take a longer heading for this one', () => {
    expect(hasPreset('## 추천 지침 10', P)).toBe(false);
  });
});
