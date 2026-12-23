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
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-panes-')); });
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
    sm, planner, store,
  });
  return {
    server,
    store,
    auth: { authorization: 'Bearer t' },
    close: async () => { await server.close(); store.close(); },
  };
}

describe('panes routes', () => {
  it('PUT then GET round-trip a pane', async () => {
    const { server, auth, close } = setup();
    try {
      const put = await server.inject({
        method: 'PUT',
        url: '/api/panes/pane-top-left',
        headers: auth,
        payload: { tool: 'claude', activeSessionId: 's-123' },
      });
      expect(put.statusCode).toBe(200);

      const list = await server.inject({ method: 'GET', url: '/api/panes', headers: auth });
      expect(list.statusCode).toBe(200);
      expect(list.json().panes).toEqual([{
        paneId: 'pane-top-left',
        tool: 'claude',
        activeSessionId: 's-123',
      }]);
    } finally {
      await close();
    }
  });

  it('rejects PUT with malformed body (400)', async () => {
    const { server, auth, close } = setup();
    try {
      const res = await server.inject({
        method: 'PUT', url: '/api/panes/pane-top-left', headers: auth,
        payload: { tool: 12345 /* wrong type */, activeSessionId: null },
      });
      expect(res.statusCode).toBe(400);
    } finally { await close(); }
  });
});
