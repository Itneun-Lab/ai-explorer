/**
 * Per-CLI launch options (Settings › CLI 설정).
 *
 * The daemon is authoritative: SessionManager asks `effectiveCliFlags` for the
 * tool at spawn time, so every path that opens a tab (new tab, restore,
 * restart, CLI update) gets the same flags without the client having to carry
 * them. `cliOptions` absent (older configs) falls back to the legacy global
 * `yoloMode` for the CLIs that have a YOLO flag, so upgrading changes nothing
 * until the user saves the new section.
 */

import {
  CLI_OPTION_TOOLS, EXTRA_ARGS_MAX, EXTRA_ARGS_PATTERN, type CliOptions, type CliOptionTool, type CliToolOptions,
} from '../../shared/settings.js';
import { modelFlags, stripModelArgs } from '../../shared/tabModel.js';
import { tabModelApplies, type TabLaunch } from '../session/tabModel.js';
import { CODEX_INSTRUCTIONS, type KoreanAssets } from './cliLanguage.js';
import { CODEX_HANDOFF_INSTRUCTIONS } from './handoffStart.js';

/** CLIs that have an auto-approve ("YOLO") flag — see shellResolver YOLO_FLAGS. */
export const YOLO_CAPABLE_TOOLS: readonly CliOptionTool[] = ['claude', 'codex', 'agy'];

const EXTRA_ARGS_RE = new RegExp(EXTRA_ARGS_PATTERN);

export function isValidExtraArgs(s: string): boolean {
  return s.length <= EXTRA_ARGS_MAX && EXTRA_ARGS_RE.test(s);
}

export interface EffectiveCliFlags {
  yolo: boolean;
  /** Flags appended after the binary (before the YOLO flag). '' when none. */
  extraFlags: string;
}

/** The Korean-answer assets (config/cliLanguage.ts), or a function that makes
 *  them on demand: only called when the tool has the option on. */
export type KoreanAssetsSource = KoreanAssets | null | (() => KoreanAssets | null);

/** The flags that make the CLI report its state (config/cliSignals.ts) for a
 *  tool, or null/'' when that is off for it. Only called for claude, codex and agy. */
export type SignalFlagsSource = (tool: string) => string | null;

/** Whether a codex tab is told to read docs/handoff.md first
 *  (config/handoffStart.ts). `replaced`: the user's own
 *  developer_instructions are replaced by this launch either way. */
export type HandoffSource = (replaced: boolean) => boolean;

export function effectiveCliFlags(
  tool: string,
  cliOptions: CliOptions | undefined,
  legacyYolo: boolean | undefined,
  lang?: KoreanAssetsSource,
  signals?: SignalFlagsSource,
  tab?: TabLaunch,
  handoff?: HandoffSource,
): EffectiveCliFlags {
  const known = (CLI_OPTION_TOOLS as readonly string[]).includes(tool);
  const opt: CliToolOptions = known ? (cliOptions?.[tool as CliOptionTool] ?? {}) : {};
  const yoloCapable = (YOLO_CAPABLE_TOOLS as readonly string[]).includes(tool);
  const yolo = yoloCapable ? (opt.yolo ?? legacyYolo ?? false) : false;

  const parts: string[] = [];
  if (tool === 'codex' && opt.noDaemon !== false) parts.push('--no-daemon');
  if (signals && (tool === 'claude' || tool === 'codex' || tool === 'agy')) {
    const f = signals(tool);
    if (f) parts.push(f);
  }
  // Ours go before the user's args: an open quote in theirs can't take them in.
  if (tool === 'codex') {
    // One flag for both: a second developer_instructions would replace the first.
    const korean = opt.korean === true;
    const say = [korean ? CODEX_INSTRUCTIONS : '', handoff?.(korean) ? CODEX_HANDOFF_INSTRUCTIONS : ''].filter(Boolean);
    if (say.length > 0) parts.push(`-c developer_instructions="${say.join(' ')}"`);
  } else if (opt.korean === true && tool === 'claude') {
    const assets = typeof lang === 'function' ? lang() : (lang ?? null);
    if (assets) parts.push(`--settings "${assets.claudeSettings}" --plugin-dir "${assets.claudePlugin}"`);
  }
  // The tab's own model and effort (shared/tabModel.ts), before the user's
  // args like ours above; they replace the same flags in the user's args.
  const tm = tab && tabModelApplies(tool, tab.command) ? tab : null;
  const own = modelFlags(tool, tm);
  if (own) parts.push(own);
  const extra = (opt.extraArgs ?? '').trim();
  // Defensive: the route schema already rejects these, but a hand-edited
  // config.json must never be able to inject into the cmd.exe line.
  if (extra && isValidExtraArgs(extra)) {
    const kept = stripModelArgs(tool, extra, tm);
    if (kept) parts.push(kept);
  }
  return { yolo, extraFlags: parts.join(' ') };
}
