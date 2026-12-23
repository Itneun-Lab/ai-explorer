import { describe, expect, it } from 'vitest';
import { buildServer } from './server.js';
import { MetadataStore } from '../store/MetadataStore.js';
import { PtyManager, type FakePty } from '../session/PtyManager.js';
import { SessionManager } from '../session/SessionManager.js';
import { RestorePlanner } from '../lifecycle/RestorePlanner.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigData } from '../config/Config.js';
import type { StorageStatusSource } from '../ws/gateway.js';

function fakePty(): FakePty {
  return { pid: 1, onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} };
}

function setup(opts: {
  config?: Partial<ConfigData>;
  getWindowsBuild?: () => number | null;
  storage?: StorageStatusSource;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ai-explorer-srv-'));
  const store = MetadataStore.open(join(root, 'session.db'));
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager(() => fakePty(), hooks),
    eventRoot: join(root, 'sessions'),
    now: () => 1000,
    idGen: () => 's-1',
  });
  const planner = new RestorePlanner({ store, eventRoot: join(root, 'sessions') });
  const server = buildServer({
    config: { token: 'tok-xyz', bind: '127.0.0.1', port: 0, dataPath: root, ...opts.config },
    configPath: join(root, 'config.json'),
    sm, planner, store,
    ...(opts.getWindowsBuild ? { getWindowsBuild: opts.getWindowsBuild } : {}),
    ...(opts.storage ? { storage: opts.storage } : {}),
  });
  const cleanup = async () => { await server.close(); store.close(); rmSync(root, { recursive: true, force: true }); };
  return { server, sm, planner, cleanup };
}

describe('Fastify server', () => {
  it('refuses new and restored tabs with 503 while the data folder is unreachable', async () => {
    let ok = false;
    const storage: StorageStatusSource = {
      status: () => ({ ok, path: 'D:\data', ...(ok ? {} : { reason: 'ENOENT' }) }),
      onChange: () => () => {},
    };
    const { server, cleanup } = setup({ storage });
    try {
      for (const url of ['/api/sessions', '/api/sessions/accept-restore']) {
        const res = await server.inject({ method: 'POST', url, payload: {} });
        expect(res.statusCode).toBe(503);
        expect(res.json()).toEqual({ error: 'data-unreachable' });
      }
      // Reads still work, and once the folder is back the guard steps aside.
      expect((await server.inject({ method: 'GET', url: '/api/sessions' })).statusCode).toBe(200);
      ok = true;
      const res = await server.inject({ method: 'POST', url: '/api/sessions/accept-restore', payload: { id: 'nope', cols: 80, rows: 24 } });
      expect(res.statusCode).not.toBe(503);
    } finally {
      await cleanup();
    }
  });

  it('answers loopback callers with no token (IPC inject reports 127.0.0.1)', async () => {
    const { server, cleanup } = setup();
    try {
      const ok = await server.inject({ method: 'GET', url: '/api/health' });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ ok: true });
    } finally {
      await cleanup();
    }
  });

  it('refuses any non-loopback caller, API and static alike (no remote access)', async () => {
    const { server, cleanup } = setup();
    try {
      for (const url of ['/api/health', '/api/sessions', '/']) {
        const res = await server.inject({ method: 'GET', url, remoteAddress: '192.168.0.10' });
        expect(res.statusCode).toBe(403);
      }
    } finally {
      await cleanup();
    }
  });

  it('serves only the API: no page, no stream route, no shutdown route', async () => {
    const { server, cleanup } = setup();
    try {
      for (const [method, url] of [['GET', '/'], ['GET', '/ws'], ['POST', '/api/shutdown']] as const) {
        expect((await server.inject({ method, url })).statusCode).toBe(404);
      }
    } finally {
      await cleanup();
    }
  });
});

describe('GET /api/health — windowsBuild', () => {
  it('reports the injected Windows build number', async () => {
    const { server, cleanup } = setup({ getWindowsBuild: () => 26200 });
    try {
      const res = await server.inject({
        method: 'GET', url: '/api/health',
      });
      expect(res.json().windowsBuild).toBe(26200);
    } finally { await cleanup(); }
  });

  it('reports null off-Windows', async () => {
    const { server, cleanup } = setup({ getWindowsBuild: () => null });
    try {
      const res = await server.inject({
        method: 'GET', url: '/api/health',
      });
      expect(res.json().windowsBuild).toBeNull();
    } finally { await cleanup(); }
  });
});
