import { stubHost } from '../testHost';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { layoutStore, type PaneId } from './layoutStore.svelte';
import { sessionsStore } from './sessionsStore.svelte';
import type { SessionRow } from '../api/types';

const PANE: PaneId = 'pane-top-left';

function sess(id: string, status: 'running' | 'orphaned'): SessionRow {
  return { id, tool: 'claude', cwd: '/x', paneId: PANE, status } as unknown as SessionRow;
}

beforeEach(() => {
  stubHost();
  layoutStore.activeByPane = {};
  // Reset the private MRU history between cases (singleton store).
  (layoutStore as unknown as { activeHistory: Record<string, string[]> }).activeHistory = {};
});

describe('layoutStore.nextActiveAfterClose', () => {
  it('returns the most-recently-used still-running tab (직전에 쓰던 화면)', () => {
    sessionsStore.sessions = [sess('A', 'running'), sess('B', 'running'), sess('C', 'running')];
    layoutStore.setActive(PANE, 'A');
    layoutStore.setActive(PANE, 'B');
    layoutStore.setActive(PANE, 'C'); // MRU order now: C, B, A
    // Closing the active C → fall back to B (the previously-focused tab).
    expect(layoutStore.nextActiveAfterClose(PANE, 'C')).toBe('B');
  });

  it('skips an orphaned MRU tab in favor of a running one (검은 화면 회피)', () => {
    sessionsStore.sessions = [sess('A', 'running'), sess('B', 'orphaned'), sess('C', 'running')];
    layoutStore.setActive(PANE, 'A');
    layoutStore.setActive(PANE, 'B');
    layoutStore.setActive(PANE, 'C'); // MRU: C, B(orphaned), A
    // B is most-recent but suspended → skip to A (next running).
    expect(layoutStore.nextActiveAfterClose(PANE, 'C')).toBe('A');
  });

  it('falls back to any remaining running tab when history is empty', () => {
    sessionsStore.sessions = [sess('A', 'orphaned'), sess('B', 'running')];
    // No setActive calls → no history; prefer the running one.
    expect(layoutStore.nextActiveAfterClose(PANE, 'X')).toBe('B');
  });

  it('returns null when no tabs remain in the pane', () => {
    sessionsStore.sessions = [sess('A', 'running')];
    expect(layoutStore.nextActiveAfterClose(PANE, 'A')).toBeNull();
  });

  it('uses an orphaned tab only if nothing running remains', () => {
    sessionsStore.sessions = [sess('A', 'orphaned'), sess('B', 'orphaned')];
    layoutStore.setActive(PANE, 'A');
    layoutStore.setActive(PANE, 'B');
    // Both suspended — return the MRU one rather than null.
    expect(layoutStore.nextActiveAfterClose(PANE, 'B')).toBe('A');
  });
});
