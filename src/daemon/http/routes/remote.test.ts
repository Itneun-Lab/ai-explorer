import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { MetadataStore } from '../../store/MetadataStore.js';
import { PtyManager, type FakePty } from '../../session/PtyManager.js';
import { SessionManager } from '../../session/SessionManager.js';
import { RestorePlanner } from '../../lifecycle/RestorePlanner.js';
import { Config, type ConfigData } from '../../config/Config.js';
import { RemoteOffError, RemoteWeb, type RemoteStatus } from '../../remote/RemoteWeb.js';
import { buildServer } from '../server.js';
import type { RemoteRoutesApi } from './remote.js';

function fakePty(): FakePty {
  return { pid: 1, onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} };
}

class FakeRemote implements RemoteRoutesApi {
  calls: string[] = [];
  s: RemoteStatus = {
    enabled: false, port: 58490, listening: false, error: null, devices: [], code: null,
    serveCommand: 'tailscale serve --bg http://127.0.0.1:58490',
  };
  status(): RemoteStatus { return { ...this.s }; }
  async setEnabled(on: boolean): Promise<RemoteStatus> {
    this.calls.push(`enabled:${on}`);
    this.s = { ...this.s, enabled: on, listening: on };
    return this.status();
  }
  async setPort(port: number): Promise<RemoteStatus> {
    this.calls.push(`port:${port}`);
    this.s = { ...this.s, port };
    return this.status();
  }
  newCode(): RemoteStatus {
    if (!this.s.listening) throw new RemoteOffError();
    this.s = { ...this.s, code: { code: '123456', expiresAt: 99 } };
    return this.status();
  }
  removeDevice(id: string): RemoteStatus | null {
    if (!this.s.devices.some((d) => d.id === id)) return null;
    this.s = { ...this.s, devices: this.s.devices.filter((d) => d.id !== id) };
    return this.status();
  }
}

let root: string;
const closers: (() => Promise<void>)[] = [];
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'ai-explorer-remote-routes-')); });
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  await rm(root, { recursive: true, force: true });
});

function setup(remoteWeb?: (parts: { sm: SessionManager; config: ConfigData; configPath: string }) => RemoteRoutesApi) {
  const store = MetadataStore.open(join(root, 'session.db'));
  let n = 0;
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager(() => fakePty(), hooks),
    eventRoot: join(root, 'sessions'),
    now: () => 1,
    idGen: () => `s${++n}`,
  });
  const configPath = join(root, 'config.json');
  const config = Config.bootstrap(configPath);
  const planner = new RestorePlanner({ store, eventRoot: join(root, 'sessions') });
  const rw = remoteWeb?.({ sm, config, configPath });
  const server: FastifyInstance = buildServer({
    config, configPath, sm, planner, store,
    ...(rw ? { remoteWeb: rw } : {}),
  });
  closers.push(async () => { await server.close(); store.close(); });
  return { server, config, configPath, rw };
}

const put = (server: FastifyInstance, payload: unknown) =>
  server.inject({ method: 'PUT', url: '/api/remote', payload: payload as Record<string, unknown> });

describe('desktop /api/remote routes', () => {
  it('are not there without a remote web', async () => {
    const { server } = setup();
    expect((await server.inject({ method: 'GET', url: '/api/remote' })).statusCode).toBe(404);
  });

  it('GET answers the status', async () => {
    const fake = new FakeRemote();
    const { server } = setup(() => fake);
    const res = await server.inject({ method: 'GET', url: '/api/remote' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(fake.s);
  });

  it('PUT refuses a bad body: bad port, extra member, wrong type, empty', async () => {
    const fake = new FakeRemote();
    const { server } = setup(() => fake);
    for (const body of [
      { port: 80 }, { port: 65536 }, { port: 58490.5 }, { port: '58490' },
      { enabled: 'true' }, { enabled: 1 },
      { enabled: true, extra: 1 },
      {},
    ]) {
      const res = await put(server, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    const arr = await server.inject({ method: 'PUT', url: '/api/remote', headers: { 'content-type': 'application/json' }, payload: '[true]' });
    expect(arr.statusCode).toBe(400);
    expect(fake.calls).toEqual([]);
  });

  it('PUT applies enabled and port (port first when turning on, off first when turning off)', async () => {
    const fake = new FakeRemote();
    const { server } = setup(() => fake);
    let res = await put(server, { enabled: true, port: 60000 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ enabled: true, port: 60000, listening: true });
    expect(fake.calls).toEqual(['port:60000', 'enabled:true']);
    fake.calls = [];
    res = await put(server, { enabled: false, port: 60001 });
    expect(res.json()).toMatchObject({ enabled: false, port: 60001 });
    expect(fake.calls).toEqual(['enabled:false', 'port:60001']);
    fake.calls = [];
    res = await put(server, { port: 1024 });
    expect(res.json()).toMatchObject({ port: 1024 });
    expect(fake.calls).toEqual(['port:1024']);
  });

  it('POST code: 409 while off, the code while on', async () => {
    const fake = new FakeRemote();
    const { server } = setup(() => fake);
    let res = await server.inject({ method: 'POST', url: '/api/remote/code' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'off' });
    await fake.setEnabled(true);
    res = await server.inject({ method: 'POST', url: '/api/remote/code' });
    expect(res.statusCode).toBe(200);
    expect(res.json().code).toEqual({ code: '123456', expiresAt: 99 });
  });

  it('DELETE a device: the status without it, 404 when unknown', async () => {
    const fake = new FakeRemote();
    fake.s.devices = [{ id: 'd1', name: '폰', createdAt: 1, lastSeenAt: null, push: false }];
    const { server } = setup(() => fake);
    expect((await server.inject({ method: 'DELETE', url: '/api/remote/devices/nope' })).statusCode).toBe(404);
    const res = await server.inject({ method: 'DELETE', url: '/api/remote/devices/d1' });
    expect(res.statusCode).toBe(200);
    expect(res.json().devices).toEqual([]);
  });

  it('remoteWeb is not part of the global settings', async () => {
    const { server, config, configPath } = setup(() => new FakeRemote());
    const got = await server.inject({ method: 'GET', url: '/api/settings' });
    expect(Object.keys(got.json())).not.toContain('remoteWeb');
    await server.inject({ method: 'PUT', url: '/api/settings', payload: { remoteWeb: { enabled: true, port: 60000 } } });
    expect(config.remoteWeb).toBeUndefined();
    expect(Config.load(configPath).remoteWeb).toBeUndefined();
  });

  it('with the real controller: on, a code, an unknown device, off', async () => {
    const s = createServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    const port = (s.address() as AddressInfo).port;
    await new Promise<void>((r) => s.close(() => r()));
    let web: RemoteWeb | null = null;
    const { server, config } = setup(({ sm, config: c, configPath }) => {
      web = new RemoteWeb({
        root, config: c, configPath, sm,
        schedules: { outsideBlock: () => null, holdOf: () => null, deliverOutside: async () => ({ ok: true }) },
        groups: () => [], isVisible: () => false, win32Input: false, staticDir: null,
        sendPush: async () => 201, closeCapMs: 300,
      });
      return web;
    });
    closers.unshift(async () => { await web?.shutdown(); });

    expect((await server.inject({ method: 'POST', url: '/api/remote/code' })).statusCode).toBe(409);
    let res = await put(server, { port, enabled: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ enabled: true, listening: true, port, error: null, devices: [] });
    expect(config.remoteWeb).toEqual({ enabled: true, port });
    expect(existsSync(join(root, 'remote-web.json'))).toBe(true);

    res = await server.inject({ method: 'POST', url: '/api/remote/code' });
    expect(res.statusCode).toBe(200);
    expect(res.json().code.code).toMatch(/^\d{6}$/);
    expect((await server.inject({ method: 'DELETE', url: '/api/remote/devices/nope' })).statusCode).toBe(404);

    res = await put(server, { enabled: false });
    expect(res.json()).toMatchObject({ enabled: false, listening: false, code: null });
    expect(config.remoteWeb).toEqual({ enabled: false, port });
  });
});
