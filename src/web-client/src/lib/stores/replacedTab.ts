import { sessionsStore } from './sessionsStore.svelte';
import { layoutStore, type PaneId } from './layoutStore.svelte';
import { groupsStore } from './groupsStore.svelte';
import { settingsStore } from './settingsStore.svelte';

/** What {@link applyReplaced} reads and changes (the real stores, or fakes). */
export interface ReplacedDeps {
  placeReplaced(oldId: string, newId: string): Promise<void>;
  paneOf(id: string): string | null | undefined;
  panes(): readonly string[];
  focusedPane(): string | null;
  activeByPane(): Readonly<Record<string, string | null>>;
  setActive(paneId: string, id: string): void;
  movePane(id: string, paneId: string): Promise<void>;
  savedScreen(): string | null;
  setSavedScreen(key: string): void;
  groupsMode(): boolean;
}

/**
 * A tab a schedule reopened got a new id (session-replaced). The client's
 * own reopens update the screen where they are made; this does the same for
 * one the daemon made: the new row takes the old one's place in the list, a
 * pane that showed the old tab shows the new one, a lone-tab screen
 * (`t:<id>`) follows it, and a tab whose pane is not in the current layout
 * (it was closed under another layout) moves to a pane that is. Running it
 * again for the same ids changes nothing.
 */
export async function applyReplaced(oldId: string, newId: string, deps: ReplacedDeps = realDeps): Promise<void> {
  // Read before the refresh: the old id leaves the list with it.
  const showedIn = Object.entries(deps.activeByPane()).filter(([, id]) => id === oldId).map(([pane]) => pane);
  const loneScreen = deps.savedScreen() === `t:${oldId}`;
  await deps.placeReplaced(oldId, newId);
  // Unless the user picked another tab meanwhile.
  for (const pane of showedIn) if (deps.activeByPane()[pane] === oldId) deps.setActive(pane, newId);
  if (loneScreen && deps.savedScreen() === `t:${oldId}`) deps.setSavedScreen(`t:${newId}`);
  if (deps.groupsMode()) return;
  const pane = deps.paneOf(newId);
  const panes = deps.panes();
  if (pane === undefined || (pane !== null && panes.includes(pane))) return;
  const focused = deps.focusedPane();
  const target = focused !== null && panes.includes(focused) ? focused : panes[0];
  if (target) await deps.movePane(newId, target);
}

const realDeps: ReplacedDeps = {
  placeReplaced: (o, n) => sessionsStore.placeReplaced(o, n),
  paneOf: (id) => sessionsStore.sessions.find((s) => s.id === id)?.paneId,
  panes: () => layoutStore.panes(),
  focusedPane: () => layoutStore.focusedPaneId,
  activeByPane: () => layoutStore.activeByPane,
  setActive: (pane, id) => layoutStore.setActive(pane as PaneId, id),
  movePane: (id, pane) => sessionsStore.movePane(id, pane),
  savedScreen: () => groupsStore.savedScreen,
  setSavedScreen: (key) => { groupsStore.savedScreen = key; },
  groupsMode: () => settingsStore.screenStyle === 'groups',
};
