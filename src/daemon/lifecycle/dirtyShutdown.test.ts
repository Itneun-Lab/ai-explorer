import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LockFile } from './LockFile.js';
import { MetadataStore } from '../store/MetadataStore.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ai-explorer-dirty-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('dirty shutdown end-to-end', () => {
  it('marks running sessions as orphaned with closed_at from the heartbeat', () => {
    const lockPath = join(dir, 'daemon.lock');
    const dbPath = join(dir, 'session.db');

    // ----- Run 1: a previous daemon acquired the lock, created a running session, then crashed -----
    LockFile.acquire(lockPath, { pid: 11111, version: '3.0.0-dev.0' }, () => 1000);
    LockFile.heartbeat(lockPath, () => 5000);
    {
      const store = MetadataStore.open(dbPath);
      store.createSession({
        id: 'sess-A', tool: 'claude', cwd: 'D:/work', paneId: 'pane-top-left', tabLabel: 'main',
      }, 1000);
      store.updateLastSeen('sess-A', 5000);
      store.close();
    }
    // Daemon crashed: lock file remains, no release(), PID is dead.

    // ----- Run 2: new daemon starts up -----
    const inspect = LockFile.inspect(lockPath, () => false /* old PID is dead */);
    expect(inspect.state).toBe('dirty');
    const heartbeatAt = inspect.state === 'dirty' && inspect.data
      ? inspect.data.heartbeatAt
      : Date.now();

    const store = MetadataStore.open(dbPath);
    store.markRunningAsOrphaned(heartbeatAt);
    const row = store.getSession('sess-A');
    expect(row?.status).toBe('orphaned');
    expect(row?.closedAt).toBe(5000);

    // restore offers are the orphaned set
    const offers = store.listSessions('orphaned').map((s) => ({
      id: s.id, tool: s.tool, cwd: s.cwd, tabLabel: s.tabLabel,
      lastSeenAt: s.lastSeenAt, paneId: s.paneId,
    }));
    expect(offers).toHaveLength(1);
    expect(offers[0]?.id).toBe('sess-A');
    store.close();
  });
});
