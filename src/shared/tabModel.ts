/**
 * Per-tab model and effort (docs/superpowers/specs/2026-12-21-tab-model-design.md).
 * Nothing set = the CLI's own defaults: the app adds no flag. Both values end
 * up on a cmd.exe command line, so every value is checked here, and the
 * daemon checks again right before a start.
 */
export const MODEL_TOOLS = ['claude', 'codex', 'agy', 'opencode'] as const;
export type ModelTool = (typeof MODEL_TOOLS)[number];

export interface TabModel { model: string | null; effort: string | null }

/** A first character that is a letter or digit: a value can't pass as a flag. */
export const MODEL_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._\\-/:@\\[\\]]{0,127}$';
const MODEL_RE = new RegExp(MODEL_PATTERN);
/** The shape every effort must have (the route schema); the per-CLI check is isValidEffort. */
export const EFFORT_PATTERN = '^[a-z]{1,16}$';
/** codex: levels differ per model and new ones appear (persistent): shape only. */
const CODEX_EFFORT_RE = new RegExp(EFFORT_PATTERN);
/** From `claude --help` and `agy --help` (2026-12-21). */
export const FIXED_EFFORTS: Readonly<Record<'claude' | 'agy', readonly string[]>> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  agy: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
};
/** claude has no list command, so its list is text here. The aliases always
 *  name its latest models. */
export const CLAUDE_MODEL_ALIASES = ['fable', 'opus', 'sonnet', 'haiku'] as const;
/** Full names, to stay on one version: the models Anthropic lists as active
 *  that Claude Code 2.1.358 also knows (2026-12-29, newest first in each
 *  family). A newer one works through its alias, or typed into the window. */
export const CLAUDE_MODEL_VERSIONS = [
  'claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5',
  'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6',
  'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6',
  'claude-haiku-5-5', 'claude-haiku-4-5',
] as const;

/** What the window shows next to a claude name: `Opus 5.5`, `최신 Opus`. */
export function claudeModelLabel(id: string): string {
  const m = /^(?:claude-)?([a-z]+)(?:-(\d+)(?:-(\d+))?)?$/.exec(id);
  if (!m) return id;
  const family = m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1);
  return m[2] ? `${family} ${m[2]}${m[3] ? `.${m[3]}` : ''}` : `최신 ${family}`;
}

export const isModelTool = (t: string): t is ModelTool => (MODEL_TOOLS as readonly string[]).includes(t);
export const isValidModel = (m: string): boolean => MODEL_RE.test(m);
export function isValidEffort(tool: string, e: string): boolean {
  if (tool === 'claude' || tool === 'agy') return FIXED_EFFORTS[tool].includes(e);
  if (tool === 'codex') return CODEX_EFFORT_RE.test(e);
  return false;
}
/** Whether the CLI takes an effort at start (opencode does not). */
export const takesEffort = (tool: string): boolean => tool === 'claude' || tool === 'codex' || tool === 'agy';

/** The launch flags for a tab's choice; '' for none. Invalid parts are left out. */
export function modelFlags(tool: string, tm: Partial<TabModel> | null | undefined): string {
  if (!tm || !isModelTool(tool)) return '';
  const out: string[] = [];
  const m = tm.model;
  if (m && isValidModel(m)) out.push(tool === 'codex' || tool === 'opencode' ? `-m ${m}` : `--model ${m}`);
  const e = tm.effort;
  if (e && isValidEffort(tool, e)) out.push(tool === 'codex' ? `-c model_reasoning_effort="${e}"` : `--effort ${e}`);
  return out.join(' ');
}

/** Split on spaces outside double quotes; tokens keep their quotes. */
function tokens(s: string): string[] {
  return s.match(/(?:[^\s"]+|"[^"]*"?)+/g) ?? [];
}
const unquote = (t: string): string => t.replace(/"/g, '');
const isEffortConfig = (v: string | undefined): boolean => unquote(v ?? '').startsWith('model_reasoning_effort=');
/** codex `-c model=…` sets the model too. */
const isModelConfig = (v: string | undefined): boolean => unquote(v ?? '').startsWith('model=');

/** The user's extra args without the flags the tab's own choice replaces, so
 *  the CLI never sees two (which one wins differs per CLI). */
export function stripModelArgs(tool: string, extra: string, tm: Partial<TabModel> | null | undefined): string {
  if (!tm || !isModelTool(tool)) return extra;
  const dropModel = !!tm.model && isValidModel(tm.model);
  const dropEffort = !!tm.effort && isValidEffort(tool, tm.effort);
  if (!dropModel && !dropEffort) return extra;
  const shortM = tool === 'codex' || tool === 'opencode';
  const t = tokens(extra);
  const out: string[] = [];
  for (let i = 0; i < t.length; i++) {
    const a = t[i] as string;
    if (dropModel) {
      if (a === '--model' || (shortM && a === '-m')) { i++; continue; }
      if (a.startsWith('--model=') || (shortM && /^-m[^-]/.test(a))) continue;
      if (tool === 'codex') {
        if ((a === '-c' || a === '--config') && isModelConfig(t[i + 1])) { i++; continue; }
        const eq = /^(?:-c|--config)=(.*)$/.exec(a);
        if (eq && isModelConfig(eq[1])) continue;
      }
    }
    if (dropEffort) {
      if (tool === 'codex') {
        if ((a === '-c' || a === '--config') && isEffortConfig(t[i + 1])) { i++; continue; }
        const eq = /^(?:-c|--config)=(.*)$/.exec(a);
        if (eq && isEffortConfig(eq[1])) continue;
      } else {
        if (a === '--effort') { i++; continue; }
        if (a.startsWith('--effort=')) continue;
      }
    }
    out.push(a);
  }
  return out.join(' ');
}

/** The tab's small label: `opus·high`, or null when it runs on the CLI's defaults. */
export function modelBadge(tm: Partial<TabModel> | null | undefined): string | null {
  const parts = [tm?.model, tm?.effort].filter((x): x is string => !!x);
  return parts.length ? parts.join('·') : null;
}
