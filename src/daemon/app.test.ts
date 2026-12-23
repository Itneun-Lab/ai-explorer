import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, createServer, type AddressInfo } from 'node:net';
import { startDaemon } from './app.js';
import { Config } from './config/Config.js';

function isolatedRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ai-explorer-daemon-'));
  // startDaemon reads AI_EXPLORER_ROOT for everything (config, lock, db).
  process.env['AI_EXPLORER_ROOT'] = root;
  return root;
}

describe('startDaemon (Electron-embed mode)', () => {
  it('returns a handle with config, /api/health answers without a listener, shutdown releases the lock', async () => {
    const root = isolatedRoot();
    try {
      const handle = await startDaemon({ cliAutoUpdate: false });
      expect(handle.config.token).toMatch(/^[A-Za-z0-9_-]+$/);

      expect(handle.server.server.listening).toBe(false);
      const res = await handle.server.inject({ method: 'GET', url: '/api/health' });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { ok: boolean; pid: number };
      expect(body.ok).toBe(true);
      expect(body.pid).toBe(process.pid);

      // Lockfile exists with our pid while we're up
      const lockPath = join(root, 'daemon.lock');
      expect(existsSync(lockPath)).toBe(true);
      const lockData = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid: number };
      expect(lockData.pid).toBe(process.pid);

      await handle.shutdown('test');
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      delete process.env['AI_EXPLORER_ROOT'];
    }
  });

  it('does not register SIGINT/SIGTERM handlers (the app owns teardown)', async () => {
    const root = isolatedRoot();
    const beforeSigint = process.listenerCount('SIGINT');
    const beforeSigterm = process.listenerCount('SIGTERM');
    try {
      const handle = await startDaemon({ cliAutoUpdate: false });
      expect(process.listenerCount('SIGINT')).toBe(beforeSigint);
      expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm);
      await handle.shutdown('test');
    } finally {
      rmSync(root, { recursive: true, force: true });
      delete process.env['AI_EXPLORER_ROOT'];
    }
  });

});

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect(port, '127.0.0.1');
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
  });
}

describe('startDaemon and the remote web', () => {
  it('off by default: nothing made for it, and /api/remote says off', async () => {
    const root = isolatedRoot();
    try {
      const handle = await startDaemon({ cliAutoUpdate: false });
      const res = await handle.server.inject({ method: 'GET', url: '/api/remote' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ enabled: false, listening: false, error: null, devices: [], code: null });
      await handle.shutdown('test');
      expect(existsSync(join(root, 'remote-web.json'))).toBe(false);
      expect(Config.load(join(root, 'config.json')).remoteWeb).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
      delete process.env['AI_EXPLORER_ROOT'];
    }
  });

  it('on in the settings: listens from the start and closes at shutdown, the setting kept', async () => {
    const root = isolatedRoot();
    try {
      const port = await freePort();
      const configPath = join(root, 'config.json');
      Config.bootstrap(configPath);
      Config.update(configPath, { remoteWeb: { enabled: true, port } });
      const handle = await startDaemon({ cliAutoUpdate: false });
      expect(await canConnect(port)).toBe(true);
      const res = await handle.server.inject({ method: 'GET', url: '/api/remote' });
      expect(res.json()).toMatchObject({ enabled: true, listening: true, port });
      await handle.shutdown('test');
      expect(await canConnect(port)).toBe(false);
      expect(Config.load(configPath).remoteWeb).toEqual({ enabled: true, port });
    } finally {
      await rm(root, { recursive: true, force: true });
      delete process.env['AI_EXPLORER_ROOT'];
    }
  });
});
