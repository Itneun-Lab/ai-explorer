import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../store/MetadataStore.js';
import { EventLog } from '../store/EventLog.js';
import { RestorePlanner } from './RestorePlanner.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ai-explorer-rp-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('RestorePlanner.compute', () => {
  it('returns an empty list when no orphans exist', () => {
    const store = MetadataStore.open(join(root, 'session.db'));
    const planner = new RestorePlanner({ store, eventRoot: join(root, 'sessions') });
    expect(planner.compute()).toEqual([]);
    store.close();
  });

  it('returns one offer per orphaned session, newest first', () => {
    const store = MetadataStore.open(join(root, 'session.db'));
    store.createSession({ id: 'a', tool: 'claude', cwd: 'D:/a', tabLabel: 'A' }, 1000);
    store.createSession({ id: 'b', tool: 'codex',  cwd: 'D:/b', tabLabel: 'B' }, 2000);
    store.markRunningAsOrphaned(5000);

    const planner = new RestorePlanner({ store, eventRoot: join(root, 'sessions') });
    const offers = planner.compute();
    expect(offers.map((o) => o.id)).toEqual(['b', 'a']); // by lastSeenAt desc
    expect(offers[0]).toMatchObject({ tool: 'codex', cwd: 'D:/b', tabLabel: 'B' });
    store.close();
  });

  it('attaches a screenPreview from the event log if events exist', () => {
    const store = MetadataStore.open(join(root, 'session.db'));
    store.createSession({ id: 's', tool: 'claude', cwd: 'D:/x' }, 1000);
    store.markRunningAsOrphaned(2000);

    const log = EventLog.open(join(root, 'sessions'), 's');
    log.write({ ts: 1, kind: 'output', payload: { data: 'hello world' } });
    log.close();

    const planner = new RestorePlanner({ store, eventRoot: join(root, 'sessions') });
    const offers = planner.compute();
    expect(offers[0]?.screenPreview).toBe('hello world');
    store.close();
  });

  it('an unreadable log gives an empty preview instead of failing every offer', () => {
    const store = MetadataStore.open(join(root, 'session.db'));
    store.createSession({ id: 'bad', tool: 'claude', cwd: 'D:/x' }, 1000);
    store.createSession({ id: 'ok', tool: 'codex', cwd: 'D:/y' }, 2000);
    store.markRunningAsOrphaned(3000);
    // A file where the log folder should be: reading it throws (ENOTDIR),
    // like a log folder on a failing drive.
    mkdirSync(join(root, 'sessions'), { recursive: true });
    writeFileSync(join(root, 'sessions', 'bad'), 'not a folder');
    const log = EventLog.open(join(root, 'sessions'), 'ok');
    log.write({ ts: 1, kind: 'output', payload: { data: 'fine' } });
    log.close();

    const planner = new RestorePlanner({ store, eventRoot: join(root, 'sessions') });
    const offers = planner.compute();
    expect(offers.map((o) => [o.id, o.screenPreview])).toEqual([['ok', 'fine'], ['bad', '']]);
    store.close();
  });

  it('screenPreview is empty when no event log directory exists', () => {
    const store = MetadataStore.open(join(root, 'session.db'));
    store.createSession({ id: 's', tool: 'claude', cwd: 'D:/x' }, 1000);
    store.markRunningAsOrphaned(2000);

    const planner = new RestorePlanner({ store, eventRoot: join(root, 'sessions') });
    const offers = planner.compute();
    expect(offers[0]?.screenPreview).toBe('');
    store.close();
  });
});
