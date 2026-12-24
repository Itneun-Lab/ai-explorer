import type { TabModel } from '../../../shared/tabModel';

/** Nothing chosen: the CLI runs on its own defaults. */
export const NO_MODEL_CHOICE: TabModel = { model: null, effort: null };

/** What a new tab's choice adds to the create request: only the parts set
 *  (an unset one is left out, so the daemon sees the CLI's default). */
export function modelFields(choice: Partial<TabModel> | null | undefined): { model?: string; effort?: string } {
  return {
    ...(choice?.model ? { model: choice.model } : {}),
    ...(choice?.effort ? { effort: choice.effort } : {}),
  };
}

/** Something other than the CLI's defaults was picked. */
export const hasModelChoice = (choice: Partial<TabModel> | null | undefined): boolean => !!choice?.model || !!choice?.effort;

export const sameModelChoice = (a: Partial<TabModel> | null | undefined, b: Partial<TabModel> | null | undefined): boolean =>
  (a?.model ?? null) === (b?.model ?? null) && (a?.effort ?? null) === (b?.effort ?? null);
