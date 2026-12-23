import { describe, expect, it, vi } from 'vitest';
import { HistoryStore } from './historyStore.svelte';
import type { HttpClient } from '../api/httpClient';

function fake(entries: any[]) {
  return {
    getHistory: vi.fn().mockResolvedValue(entries),
    addHistory: vi.fn().mockResolvedValue(undefined),
    deleteHistory: vi.fn().mockResolvedValue(undefined),
  } as unknown as HttpClient;
}

describe('HistoryStore', () => {
  it('groups loaded entries by tool', async () => {
    const c = fake([
      { tool: 'claude', name: 'a', path: '/a', usedAt: 1 },
      { tool: 'codex', name: 'b', path: '/b', usedAt: 2 },
      { tool: 'claude', name: 'c', path: '/c', usedAt: 3 },
    ]);
    const s = new HistoryStore(c);
    await s.load();
    expect(s.byTool('claude')).toHaveLength(2);
    expect(s.byTool('codex')).toHaveLength(1);
  });

  it('add inserts and reorders local cache', async () => {
    const c = fake([]);
    const s = new HistoryStore(c);
    await s.load();
    await s.add('claude', 'app', '/p');
    expect(c.addHistory).toHaveBeenCalled();
    expect(s.byTool('claude')[0]).toMatchObject({ name: 'app', path: '/p' });
  });

  it('remove evicts from local cache', async () => {
    const c = fake([{ tool: 'claude', name: 'a', path: '/a', usedAt: 1 }]);
    const s = new HistoryStore(c);
    await s.load();
    await s.remove('claude', '/a');
    expect(s.byTool('claude')).toHaveLength(0);
  });
});
