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

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-restore-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function setup() {
  const store = MetadataStore.open(join(root, 'session.db'));
  let nextId = 0;
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager(() => fakePty(), hooks),
    eventRoot: join(root, 'sessions'),
    now: () => 9999,
    idGen: () => `s-${++nextId}`,
  });
  const planner = new RestorePlanner({ store, eventRoot: join(root, 'sessions') });
  const server = buildServer({
    config: { token: 't', bind: '127.0.0.1', port: 0, dataPath: root },
    configPath: join(root, 'config.json'),
    sm, planner, store,
  });
  const auth = { authorization: 'Bearer t' };
  return { server, sm, store, planner, auth, close: async () => { await server.close(); store.close(); } };
}

describe('restore routes', () => {
  it('GET /api/sessions/pending-restore returns offers built from orphans', async () => {
    const { server, store, auth, close } = setup();
    try {
      store.createSession({ id: 'o-1', tool: 'claude', cwd: join(root, 'p1'), tabLabel: 'main' }, 1000);
      store.markRunningAsOrphaned(5000);

      const res = await server.inject({ method: 'GET', url: '/api/sessions/pending-restore', headers: auth });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.offers).toHaveLength(1);
      expect(body.offers[0]).toMatchObject({ id: 'o-1', tool: 'claude', cwd: join(root, 'p1') });
    } finally { await close(); }
  });

  it('POST /api/sessions/accept-restore respawns and returns the new id', async () => {
    const { server, store, auth, close } = setup();
    try {
      store.createSession({ id: 'o-1', tool: 'claude', cwd: join(root, 'p1') }, 1000);
      store.markRunningAsOrphaned(5000);
      const res = await server.inject({
        method: 'POST', url: '/api/sessions/accept-restore', headers: auth,
        payload: { id: 'o-1', cols: 80, rows: 24 },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.newId).toBe('s-1');
      expect(store.getSession('s-1')?.tool).toBe('claude');
      expect(store.getSession('s-1')?.cwd).toBe(join(root, 'p1'));
    } finally { await close(); }
  });

  it('POST /api/sessions/accept-restore on a non-orphan returns 409', async () => {
    const { server, sm, auth, close } = setup();
    try {
      const live = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const res = await server.inject({
        method: 'POST', url: '/api/sessions/accept-restore', headers: auth,
        payload: { id: live, cols: 80, rows: 24 },
      });
      expect(res.statusCode).toBe(409);
    } finally { await close(); }
  });

  it('accept-restore consumes the old orphan so it no longer appears in offers', async () => {
    const { server, store, planner, auth, close } = setup();
    try {
      store.createSession({ id: 'o-1', tool: 'claude', cwd: join(root, 'p1') }, 1000);
      store.markRunningAsOrphaned(5000);
      expect(planner.compute()).toHaveLength(1);

      const res = await server.inject({
        method: 'POST', url: '/api/sessions/accept-restore', headers: auth,
        payload: { id: 'o-1', cols: 80, rows: 24 },
      });
      expect(res.statusCode).toBe(200);
      expect(planner.compute()).toHaveLength(0);
      expect(store.getSession('o-1')?.status).toBe('exited');
    } finally { await close(); }
  });

  it('POST /api/sessions/discard-restore removes an offer without respawning', async () => {
    const { server, store, planner, auth, close } = setup();
    try {
      store.createSession({ id: 'o-1', tool: 'claude', cwd: join(root, 'p1') }, 1000);
      store.markRunningAsOrphaned(5000);

      const res = await server.inject({
        method: 'POST', url: '/api/sessions/discard-restore', headers: auth,
        payload: { id: 'o-1' },
      });
      expect(res.statusCode).toBe(200);
      expect(planner.compute()).toHaveLength(0);
      expect(store.getSession('o-1')?.status).toBe('exited');
    } finally { await close(); }
  });

  it('POST /api/sessions/discard-restore on a non-orphan returns 409', async () => {
    const { server, sm, auth, close } = setup();
    try {
      const live = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const res = await server.inject({
        method: 'POST', url: '/api/sessions/discard-restore', headers: auth,
        payload: { id: live },
      });
      expect(res.statusCode).toBe(409);
    } finally { await close(); }
  });
});
