import { staysClosed, type SessionRow } from './api/types';

/**
 * Start-up auto-restore in 영역별 탭: each pane gets back the tab it showed
 * when the app closed (`shown`, from the panes table) — restored, or, for one
 * closed on purpose, shown closed. A pane with no such record, or whose tab is no
 * longer one of its closed tabs, gets none: its tabs stay faded (restored on
 * click) and it shows "pick a tab". Before v3.5.53 the most recently active
 * output won, so a tab a schedule ran in at night took the pane over.
 */
export function pickStartupTabs(
  sessions: readonly SessionRow[],
  shown: ReadonlyMap<string, string>,
  hasActive: (paneId: string) => boolean,
): { restore: SessionRow[]; rest: SessionRow[] } {
  const restore: SessionRow[] = [];
  const rest: SessionRow[] = [];
  const panes = new Set<string>();
  for (const s of sessions) if (s.status === 'orphaned' && s.paneId) panes.add(s.paneId);
  for (const pane of panes) {
    if (hasActive(pane)) continue;
    const sid = shown.get(pane);
    const s = sid === undefined ? undefined : sessions.find((x) => x.id === sid);
    if (!s || s.paneId !== pane || s.status !== 'orphaned') continue;
    (staysClosed(s) ? rest : restore).push(s);
  }
  return { restore, rest };
}

/**
 * Which running tab each pane shows at start (a renderer reload, a second
 * window): the one it showed last if it is still running there. When that one
 * is a closed tab that auto-restore will bring back (`restoring`), the pane is
 * left empty for pickStartupTabs. Otherwise the first running tab, as before.
 */
export function pickRunningTabs(
  sessions: readonly SessionRow[],
  shown: ReadonlyMap<string, string>,
  restoring: boolean,
): Map<string, string> {
  const first = new Map<string, string>();
  for (const s of sessions) {
    if (s.status === 'running' && s.paneId && !first.has(s.paneId)) first.set(s.paneId, s.id);
  }
  const picks = new Map<string, string>();
  for (const [pane, firstId] of first) {
    const sid = shown.get(pane);
    const s = sid === undefined ? undefined : sessions.find((x) => x.id === sid && x.paneId === pane);
    if (s?.status === 'running') picks.set(pane, s.id);
    else if (s?.status === 'orphaned' && restoring) continue;
    else picks.set(pane, firstId);
  }
  return picks;
}
