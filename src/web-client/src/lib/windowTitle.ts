import type { SessionRow } from './api/types';
import { TOOL_LABELS } from './constants';
import { groupsStore } from './stores/groupsStore.svelte';
import { layoutStore } from './stores/layoutStore.svelte';
import { sessionsStore } from './stores/sessionsStore.svelte';
import { settingsStore } from './stores/settingsStore.svelte';
import { folderName } from './workDone';

export const APP_TITLE = 'AI Explorer';

/** The tab in front of the user: the focused pane's or slot's (the maximized
 *  one's when there is one), running or closed. */
export function frontTab(): SessionRow | null {
  if (settingsStore.screenStyle === 'groups') return groupsStore.frontTab();
  const pane = layoutStore.maximizedPaneId ?? layoutStore.currentPane();
  const sid = pane && layoutStore.getActive(pane);
  return sessionsStore.sessions.find((s) => s.id === sid) ?? null;
}

/**
 * "빼꼼 - Claude - AI Explorer". Time trackers read the window title to tell
 * projects apart and start a new entry whenever it changes, so it holds the
 * folder and the CLI only: no path, tab name, progress or time.
 */
export function windowTitle(s: Pick<SessionRow, 'cwd' | 'tool'> | null): string {
  return s ? `${folderName(s.cwd)} - ${TOOL_LABELS[s.tool] ?? s.tool} - ${APP_TITLE}` : APP_TITLE;
}
