import { describe, expect, it } from 'vitest';
import { ClosedTabsStore } from './closedTabsStore.svelte';

describe('ClosedTabsStore', () => {
  it('push + pop in LIFO order', () => {
    const s = new ClosedTabsStore();
    s.push({ tool: 'claude', name: 'a', cwd: '/a', paneId: 'pane-only', label: 'a' });
    s.push({ tool: 'codex', name: 'b', cwd: '/b', paneId: 'pane-only', label: 'b' });
    expect(s.pop()?.name).toBe('b');
    expect(s.pop()?.name).toBe('a');
    expect(s.pop()).toBeUndefined();
  });

  it('caps at MAX_CLOSED_TABS', () => {
    const s = new ClosedTabsStore();
    for (let i = 0; i < 25; i++) s.push({ tool: 'shell', name: `n${i}`, cwd: '/', paneId: 'pane-only', label: `n${i}` });
    expect(s.size).toBe(20);
    expect(s.pop()?.name).toBe('n24');
  });
});
