import { EXTRA_ARGS_BAD } from '../../../shared/settings';
import type { CliOptionTool, CliOptions } from './api/types';
import { isHiddenTool, isRetiredTool } from './constants';

/**
 * CLI 설정 (per-CLI launch options) — the editing model of Settings' CLI 설정
 * section, as pure functions. Replaces the old global YOLO section: seeded from
 * the persisted cliOptions, falling back to the legacy global yoloMode so the
 * toggles show what the daemon is actually doing today.
 *
 * OpenCode is retired: no tab and no checks here. Its saved `cliOptions.opencode`
 * (if any) is kept by the daemon when a save leaves it out.
 */
export const CLI_OPTION_TOOLS: readonly CliOptionTool[] = ['claude', 'codex', 'agy'];
export const YOLO_CAPABLE: readonly CliOptionTool[] = ['claude', 'codex', 'agy'];
/** CLIs with the "한국어로 답하기" option. */
export const KOREAN_CAPABLE: readonly CliOptionTool[] = ['claude', 'codex'];
export { EXTRA_ARGS_BAD };

export type LocalCliOpt = { yolo: boolean; noDaemon: boolean; extraArgs: string; korean: boolean };
export type LocalCliOptions = Record<CliOptionTool, LocalCliOpt>;

export function seedCliOptions(src: CliOptions, yoloMode: boolean): LocalCliOptions {
  const out = {} as LocalCliOptions;
  for (const t of CLI_OPTION_TOOLS) {
    const o = src[t] ?? {};
    out[t] = {
      yolo: YOLO_CAPABLE.includes(t) ? (o.yolo ?? yoloMode) : false,
      noDaemon: o.noDaemon ?? true,
      extraArgs: o.extraArgs ?? '',
      korean: KOREAN_CAPABLE.includes(t) ? (o.korean ?? false) : false,
    };
  }
  return out;
}

/** The CLIs whose options are saved and checked: all but a retired one. */
export function savedCliOptionTools(): CliOptionTool[] {
  return CLI_OPTION_TOOLS.filter((t) => !isRetiredTool(t));
}

/** Option tabs shown: a hidden CLI only if the user saved arguments for it
 *  (decided once, so the tab doesn't vanish while they are cleared); a
 *  retired one (AI-only install) never. */
export function cliOptionTabs(local: LocalCliOptions): CliOptionTool[] {
  return CLI_OPTION_TOOLS.filter(
    (t) => !isRetiredTool(t) && (!isHiddenTool(t) || local[t].extraArgs.trim() !== ''),
  );
}

/** The first saved CLI whose extra arguments hold a character the shell
 *  would interpret, or undefined. */
export function findBadExtraArgs(local: LocalCliOptions): CliOptionTool | undefined {
  return savedCliOptionTools().find((t) => EXTRA_ARGS_BAD.test(local[t].extraArgs));
}

export function buildCliOptions(local: LocalCliOptions): CliOptions {
  // OpenCode is left out: the daemon keeps its saved entry as it was.
  const out: CliOptions = {};
  for (const t of savedCliOptionTools()) {
    const l = local[t];
    const o: NonNullable<CliOptions[CliOptionTool]> = { extraArgs: l.extraArgs.trim() };
    if (YOLO_CAPABLE.includes(t)) o.yolo = l.yolo;
    if (t === 'codex') o.noDaemon = l.noDaemon;
    // Only written when on: a config that never used it stays as it was.
    if (KOREAN_CAPABLE.includes(t) && l.korean) o.korean = true;
    out[t] = o;
  }
  return out;
}
