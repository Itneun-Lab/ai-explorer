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

describe('ClosedTabsStore.putBack', () => {
  const tab = (name: string) => ({ tool: 'claude' as const, name, cwd: `/${name}`, paneId: 'pane-only', label: name });

  it('a tab that could not be reopened is next again; failing twice, it lets the others go first', () => {
    const s = new ClosedTabsStore();
    s.push(tab('a')); s.push(tab('b')); s.push(tab('gone'));
    s.putBack(s.pop()!);
    expect(s.buf.map((t) => t.name)).toEqual(['a', 'b', 'gone']);
    s.putBack(s.pop()!);
    expect(s.buf.map((t) => t.name)).toEqual(['gone', 'a', 'b']);
    expect(s.pop()?.name).toBe('b');
  });

  it('never holds more than the limit', () => {
    const s = new ClosedTabsStore();
    for (let i = 0; i < 20; i++) s.push(tab(`n${i}`));
    const t = s.pop()!;
    s.push(tab('x'));
    s.putBack(t);
    expect(s.size).toBe(20);
    expect(s.pop()?.name).toBe('n19');
  });
});
