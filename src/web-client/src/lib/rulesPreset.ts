import type { AgentRulesTool } from './api/types';
import commonMd from './rulesPresets/preset-common.md?raw';
import claudeMd from './rulesPresets/preset-claude.md?raw';
import codexMd from './rulesPresets/preset-codex.md?raw';
import agyMd from './rulesPresets/preset-agy.md?raw';

/**
 * Settings › 공통 지침 › 추천 지침: ready-made sets of working rules for any
 * CLI's global instruction file. The user reads one in full first (a
 * preview), and 넣기 only puts it at the end of the editor; nothing reaches
 * the file until they save.
 *
 * A set is the common text plus one section on using models in that CLI, so
 * each tool gets its own body (presetsFor). The wording lives in
 * rulesPresets/*.md. Each set's heading marks its block, so the panel can
 * tell it is already there — the marker is the same for every tool. A new
 * set is one more entry in presetsFor's lists.
 */
export interface RulesPreset {
  /** Stable key (list and tests). */
  id: string;
  /** Shown in the list: 추천 지침 1, 2, … */
  name: string;
  /** One line on what it covers, under the name. */
  summary: string;
  /** The block's first line, a Markdown heading. Also its marker. */
  heading: string;
  /** The rules under the heading for one tool (LF line ends). */
  body: string;
}

/** Markdown files may carry CRLF (git autocrlf): the editor holds LF. */
const clean = (s: string): string => s.replace(/\r\n/g, '\n').trim();

const COMMON = clean(commonMd);
const CLI_SECTION: Record<AgentRulesTool, string> = {
  claude: clean(claudeMd),
  codex: clean(codexMd),
  agy: clean(agyMd),
};
const CLI_SUMMARY: Record<AgentRulesTool, string> = {
  claude: 'Claude Code 모델 사용',
  codex: 'Codex 모델 사용',
  agy: 'Antigravity 모델 사용',
};
const COMMON_SUMMARY = '한국어 출력 · 탐색/구현/검증 분리 · 위임 · 구현 직후 시험 · 인수인계';

const RECOMMENDED_1_HEADING = '## 추천 지침 1';

/** The sets offered for `tool`, each with that tool's body. */
export function presetsFor(tool: AgentRulesTool): readonly RulesPreset[] {
  return [
    {
      id: 'recommended-1',
      name: '추천 지침 1',
      summary: `${COMMON_SUMMARY} · ${CLI_SUMMARY[tool]}`,
      heading: RECOMMENDED_1_HEADING,
      body: `${COMMON}\n\n${CLI_SECTION[tool]}`,
    },
  ];
}

/** What 넣기 adds: the heading, a blank line, the body. */
export function presetBlock(p: RulesPreset): string {
  return `${p.heading}\n\n${p.body}\n`;
}

/** Lines [start, end) of the set's block in `lines`: from its heading (on a
 *  line of its own, surrounding spaces ignored) up to the next heading of
 *  level 1 or 2, or the end. Null when the heading is not there. */
function blockRange(lines: string[], p: RulesPreset): { start: number; end: number } | null {
  const start = lines.findIndex((line) => line.trim() === p.heading);
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^#{1,2}\s/.test(lines[end]!)) end++;
  return { start, end };
}

/** Whether the set is in `text`: not at all, as it is now, or an earlier
 *  wording under the same heading (넣기 then puts the new one in its place). */
export type PresetState = 'absent' | 'same' | 'old';

export function presetState(text: string, p: RulesPreset): PresetState {
  const lines = text.split('\n');
  const r = blockRange(lines, p);
  if (!r) return 'absent';
  const found = lines.slice(r.start, r.end).join('\n').trim();
  return found === presetBlock(p).trim() ? 'same' : 'old';
}

/** The set's heading is in `text` (any wording). */
export function hasPreset(text: string, p: RulesPreset): boolean {
  return presetState(text, p) !== 'absent';
}

/** `text` (LF, as the editor holds it) with the set in it: added at the end
 *  one blank line after what was there, or — when an earlier wording is
 *  there — that block replaced in place. Unchanged when already current. */
export function withPreset(text: string, p: RulesPreset): string {
  const lines = text.split('\n');
  const r = blockRange(lines, p);
  if (!r) {
    const kept = text.replace(/\s+$/, '');
    return kept === '' ? presetBlock(p) : `${kept}\n\n${presetBlock(p)}`;
  }
  if (presetState(text, p) === 'same') return text;
  const before = lines.slice(0, r.start).join('\n').replace(/\s+$/, '');
  const after = lines.slice(r.end).join('\n').trim();
  const block = presetBlock(p).trimEnd();
  return [before, block, after].filter((s) => s !== '').join('\n\n') + '\n';
}
