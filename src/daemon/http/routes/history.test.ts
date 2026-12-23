import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../../store/MetadataStore.js';
import { PtyManager, type FakePty } from '../../session/PtyManager.js';
import { SessionManager } from '../../session/SessionManager.js';
import { RestorePlanner } from '../../lifecycle/RestorePlanner.js';
import { buildServer } from '../server.js';

function fakePty(): FakePty {
  return { pid: 1, onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} };
}

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-history-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function setup() {
  const store = MetadataStore.open(join(root, 'session.db'));
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager(() => fakePty(), hooks),
    eventRoot: join(root, 'sessions'),
    now: () => 1,
    idGen: () => 's',
  });
  const planner = new RestorePlanner({ store, eventRoot: join(root, 'sessions') });
  const server = buildServer({
    config: { token: 't', bind: '127.0.0.1', port: 0, dataPath: root },
    configPath: join(root, 'config.json'),
    sm,
    planner,
    store,
  });
  return {
    server,
    store,
    auth: { authorization: 'Bearer t' },
    close: async () => { await server.close(); store.close(); },
  };
}

describe('history routes', () => {
  it('POST and GET round-trip a history entry', async () => {
    const { server, auth, close } = setup();
    try {
      await server.inject({
        method: 'POST',
        url: '/api/history',
        headers: auth,
        payload: { tool: 'claude', name: 'proj1', path: 'D:/p1', usedAt: 1700000000 },
      });
      const list = await server.inject({ method: 'GET', url: '/api/history?tool=claude', headers: auth });
      expect(list.statusCode).toBe(200);
      const body = list.json();
      expect(body.history).toHaveLength(1);
      expect(body.history[0]).toMatchObject({ tool: 'claude', name: 'proj1', path: 'D:/p1' });
    } finally {
      await close();
    }
  });

  it('GET /api/history with no tool returns all entries grouped', async () => {
    const { server, store, auth, close } = setup();
    try {
      store.addHistory({ tool: 'claude', name: 'app1', path: '/p1', usedAt: 1 });
      store.addHistory({ tool: 'codex', name: 'app2', path: '/p2', usedAt: 2 });
      const res = await server.inject({ method: 'GET', url: '/api/history', headers: auth });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.history).toEqual(expect.arrayContaining([
        expect.objectContaining({ tool: 'claude', name: 'app1' }),
        expect.objectContaining({ tool: 'codex', name: 'app2' }),
      ]));
    } finally { await close(); }
  });

  it('DELETE /api/history removes an entry by tool+path', async () => {
    const { server, store, auth, close } = setup();
    try {
      store.addHistory({ tool: 'claude', name: 'app1', path: '/p1', usedAt: 1 });
      const res = await server.inject({
        method: 'DELETE', url: '/api/history', headers: auth,
        payload: { tool: 'claude', path: '/p1' },
      });
      expect(res.statusCode).toBe(200);
      expect(store.listHistory('claude')).toHaveLength(0);
    } finally { await close(); }
  });
});
