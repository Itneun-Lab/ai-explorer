import { PANE_IDS_BY_MODE, type LayoutMode } from './constants';

/**
 * Switching the split (four / two / single): where a tab on `oldPane` goes
 * so it still has a pane to render in, or null when its pane exists in the
 * new layout (or there is nothing sensible to map it to).
 */
export function targetPaneFor(oldPane: string, newMode: LayoutMode): string | null {
  // If the pane id already exists in the target layout, no remap needed.
  if (PANE_IDS_BY_MODE[newMode].includes(oldPane)) return null;

  if (newMode === 'single') return 'pane-only';
  if (newMode === 'two') {
    if (oldPane === 'pane-top-left' || oldPane === 'pane-bottom-left') return 'pane-left';
    if (oldPane === 'pane-top-right' || oldPane === 'pane-bottom-right') return 'pane-right';
    if (oldPane === 'pane-only') return 'pane-left';
  }
  if (newMode === 'four') {
    if (oldPane === 'pane-left') return 'pane-top-left';
    if (oldPane === 'pane-right') return 'pane-top-right';
    if (oldPane === 'pane-only') return 'pane-top-left';
  }
  return null;
}
