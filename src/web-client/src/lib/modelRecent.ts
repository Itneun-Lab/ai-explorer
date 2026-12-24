/**
 * The models last picked per CLI (the 모델 고르기 창's 최근 list): the 5 most
 * recent, newest first, kept in localStorage. Nothing here may throw — a
 * blocked or full storage just means no recents.
 */
export const RECENT_MODELS_MAX = 5;
const key = (tool: string): string => `aie.recentModels.${tool}`;

export function recentModels(tool: string): string[] {
  try {
    const raw = window.localStorage.getItem(key(tool));
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((m): m is string => typeof m === 'string' && m !== '').slice(0, RECENT_MODELS_MAX);
  } catch {
    return [];
  }
}

/** `model` goes to the front (a repeat moves up, it is not listed twice). */
export function rememberModel(tool: string, model: string): void {
  if (!model) return;
  const next = [model, ...recentModels(tool).filter((m) => m !== model)].slice(0, RECENT_MODELS_MAX);
  try { window.localStorage.setItem(key(tool), JSON.stringify(next)); }
  catch { /* storage blocked or full: no recents */ }
}
