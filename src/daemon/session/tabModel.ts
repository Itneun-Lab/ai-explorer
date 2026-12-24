import { isModelTool, isValidEffort, isValidModel, type TabModel } from '../../shared/tabModel.js';

/** What a tab tells effectiveCliFlags: its own model and effort, and the
 *  command it runs (docs/superpowers/specs/2026-12-21-tab-model-design.md). */
export interface TabLaunch {
  model?: string | null;
  effort?: string | null;
  command?: string | null;
}

/**
 * Whether a tab's model and effort can be used: one of the four AI CLIs
 * started as itself. A shell tab, or a CLI tab started through another
 * command, never gets the flags — one rule for the launch line, what a new
 * tab stores and the model route, so a tab never shows a value it doesn't run.
 */
export function tabModelApplies(tool: string, command: string | null | undefined): boolean {
  return isModelTool(tool) && (!command || command.toLowerCase() === tool);
}

/** The values to keep on a row: each only if it passes the checks, and both
 *  null where they can't apply. */
export function cleanTabModel(
  tool: string, command: string | null | undefined, model: string | null | undefined, effort: string | null | undefined,
): TabModel {
  if (!tabModelApplies(tool, command)) return { model: null, effort: null };
  return {
    model: model && isValidModel(model) ? model : null,
    effort: effort && isValidEffort(tool, effort) ? effort : null,
  };
}
