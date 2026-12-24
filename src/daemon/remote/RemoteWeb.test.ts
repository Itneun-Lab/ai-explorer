import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, connect, type AddressInfo, type Server, type Socket } from 'node:net';
import { request as httpRequest } from 'node:http';
import { createDecipheriv, createECDH, hkdfSync, randomBytes, type ECDH } from 'node:crypto';
import WebSocket from 'ws';
import { Config, type ConfigData } from '../config/Config.js';
import { RemoteWeb, RemoteOffError, pickRemoteDist, type RemoteSessions, type RemoteSchedules, type RemoteWebDeps } from './RemoteWeb.js';
import { RemoteStore } from './remoteStore.js';
import { COOKIE } from './guards.js';
import { KICKED } from './server.js';
import { WIN32_ESCAPE } from '../session/win32Input.js';
import { userKeys } from '../session/inputDraft.js';
import type { PushRequest } from './webPush.js';
import type { SessionRow } from '../types/session.js';
import type { WorkInfo } from '../session/workState.js';
import type { CliState } from '../session/SessionManager.js';

const R_BUSY = (p: number) => `포트 ${p}을 다른 프로그램이 쓰고 있습니다`;
const R_UNREADABLE = '원격 웹 설정 파일을 읽지 못했습니다';
const R_NO_SUB = '이 기기는 알림을 등록하지 않았습니다';
const R_EXPIRED = '알림 등록이 만료되었습니다. 알림 받기를 다시 누르세요';
const R_UNREACHABLE = '푸시 서비스에 연결하지 못했습니다';
const FCM = 'https://fcm.googleapis.com/fcm/send/';
const MOZ = 'https://updates.push.services.mozilla.com/wpush/v2/';

// ---- fakes -------------------------------------------------------------

function row(id: string, over: Partial<SessionRow> = {}): SessionRow {
  return {
    id, tool: 'claude', cwd: `C:\\work\\${id}`, command: null, profile: null, paneId: null, tabLabel: null,
    cliSessionId: null, status: 'running', exitCode: null, createdAt: 1, lastSeenAt: 1, closedAt: null,
    pinnedAt: null, groupId: null, groupSlot: null, standbyAt: null, tabOrder: 1, tabNote: null, model: null, effort: null, ...over,
  };
}

class FakeSm implements RemoteSessions {
  rows: SessionRow[] = [];
  work = new Map<string, WorkInfo>();
  cli = new Map<string, CliState>();
  keyed = new Map<string, number>();
  drafts = new Set<string>();
  writes: [string, string][] = [];
  workCbs = new Set<(sid: string, info: WorkInfo | null) => void>();
  mutCbs = new Set<() => void>();
  constructor(private readonly clock: () => number) {}
  list(): SessionRow[] { return this.rows; }
  get(id: string): SessionRow | null { return this.rows.find((r) => r.id === id) ?? null; }
  workInfo(id: string): WorkInfo | null { return this.work.get(id) ?? null; }
  cliState(id: string): CliState | null { return this.cli.get(id) ?? (this.get(id)?.status === 'running' ? 'up' : null); }
  lastKeyedAt(id: string): number | null { return this.keyed.get(id) ?? null; }
  hasDraft(id: string): boolean { return this.drafts.has(id); }
  write(id: string, data: string): void { this.writes.push([id, data]); this.keyed.set(id, this.clock()); }
  subscribe(): () => void { return () => {}; }
  readTail(): { events: never[]; complete: boolean } { return { events: [], complete: true }; }
  lastScreen(): null { return null; }
  onWorkState(cb: (sid: string, info: WorkInfo | null) => void): () => void {
    this.workCbs.add(cb);
    return () => { this.workCbs.delete(cb); };
  }
  onMutation(cb: () => void): () => void {
    this.mutCbs.add(cb);
    return () => { this.mutCbs.delete(cb); };
  }
  setWork(id: string, info: WorkInfo | null): void {
    if (info) this.work.set(id, info); else this.work.delete(id);
    for (const cb of [...this.workCbs]) cb(id, info);
  }
  mutate(): void { for (const cb of [...this.mutCbs]) cb(); }
}

class FakeSchedules implements RemoteSchedules {
  block: string | null = null;
  hold = new Map<string, 'using' | 'watching'>();
  delivered: [string, string, number | null][] = [];
  outsideBlock(): string | null { return this.block; }
  holdOf(id: string): 'using' | 'watching' | null { return this.hold.get(id) ?? null; }
  async deliverOutside(id: string, text: string, ownKeysAt: number | null): Promise<{ ok: true } | { ok: false; reason: string }> {
    this.delivered.push([id, text, ownKeysAt]);
    return this.block === null ? { ok: true } : { ok: false, reason: this.block };
  }
}

// ---- setup -------------------------------------------------------------

let root: string;
let configPath: string;
let config: ConfigData;
let clock: number;
let sm: FakeSm;
let sched: FakeSchedules;
let host: { inUse: boolean; focused: boolean };
let visible: Set<string>;
let pushes: { req: PushRequest; timeoutMs: number }[];
let pushResult: number | Error;
const webs: RemoteWeb[] = [];
const blockers: Server[] = [];
const sockets: Socket[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'aie-remote-web-'));
  configPath = join(root, 'config.json');
  config = Config.bootstrap(configPath);
  clock = 1_000_000;
  sm = new FakeSm(() => clock);
  sched = new FakeSchedules();
  host = { inUse: false, focused: false };
  visible = new Set();
  pushes = [];
  pushResult = 201;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of sockets.splice(0)) s.destroy();
  for (const w of webs.splice(0)) await w.shutdown();
  for (const b of blockers.splice(0)) await new Promise<void>((r) => b.close(() => r()));
  await rm(root, { recursive: true, force: true });
});

function make(over: Partial<RemoteWebDeps> = {}): RemoteWeb {
  const w = new RemoteWeb({
    root, config, configPath,
    sm, schedules: sched,
    groups: () => [],
    isVisible: (id) => visible.has(id),
    host: { pcInUse: () => host.inUse, windowFocused: () => host.focused },
    win32Input: false,
    now: () => clock,
    staticDir: null,
    sendPush: async (req, timeoutMs) => {
      pushes.push({ req, timeoutMs });
      if (pushResult instanceof Error) throw pushResult;
      return pushResult;
    },
    closeCapMs: 300,
    ...over,
  });
  webs.push(w);
  return w;
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function occupy(port: number): Promise<void> {
  const s = createServer();
  await new Promise<void>((r, j) => { s.once('error', j); s.listen(port, '127.0.0.1', () => r()); });
  blockers.push(s);
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect(port, '127.0.0.1');
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
  });
}

function setRemote(v: { enabled: boolean; port: number }): void {
  Object.assign(config, Config.update(configPath, { remoteWeb: v }));
}

const savedRemote = () => Config.load(configPath).remoteWeb;
const storeFile = () => join(root, 'remote-web.json');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function settle(): Promise<void> { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); }
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await sleep(10);
  }
}

function post(port: number, path: string, body: unknown, cookie?: string): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  const text = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const r = httpRequest({
      host: '127.0.0.1', port, path, method: 'POST',
      headers: {
        host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json',
        'content-length': Buffer.byteLength(text), ...(cookie ? { cookie } : {}),
      },
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
    });
    r.on('error', reject);
    r.end(text);
  });
}

/** Pairs a device over the real port; returns its cookie and id. */
async function pairDevice(w: RemoteWeb, port: number, name = '휴대폰'): Promise<{ cookie: string; id: string }> {
  const code = w.newCode().code!.code;
  const res = await post(port, '/api/pair', { code, name });
  expect(res.status).toBe(200);
  const sc = res.headers['set-cookie'] as string[];
  const cookie = String(sc[0]).split(';')[0]!;
  expect(cookie.startsWith(`${COOKIE}=`)).toBe(true);
  const dev = w.status().devices.find((d) => d.name === name);
  expect(dev).toBeDefined();
  return { cookie, id: dev!.id };
}

interface Ua { ecdh: ECDH; auth: Buffer; keys: { p256dh: string; auth: string } }
function uaKeys(): Ua {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return { ecdh, auth, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
}

/** Devices written to remote-web.json before the remote web opens it. */
function seedDevices(list: { name: string; endpoint: string | null }[]): { id: string; ua: Ua; endpoint: string | null }[] {
  const store = new RemoteStore(storeFile(), () => clock);
  store.open();
  return list.map((d) => {
    const dev = store.addDevice(d.name, `hash-${d.name}`);
    const ua = uaKeys();
    if (d.endpoint) store.setPush(dev.id, { endpoint: d.endpoint, keys: ua.keys });
    return { id: dev.id, ua, endpoint: d.endpoint };
  });
}

/** RFC 8291 in reverse, as the browser does it. */
function decrypt(body: Buffer, ua: Ua): unknown {
  const salt = body.subarray(0, 16);
  const idLen = body[20]!;
  const asPublic = body.subarray(21, 21 + idLen);
  const sealed = body.subarray(21 + idLen);
  const uaPublic = ua.ecdh.getPublicKey();
  const secret = ua.ecdh.computeSecret(asPublic);
  const hk = (ikm: Buffer, s: Buffer, info: Buffer, len: number) => Buffer.from(hkdfSync('sha256', ikm, s, info, len));
  const ikm = hk(secret, ua.auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
  const cek = hk(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hk(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  const plain = Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
  return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString('utf8'));
}

async function turnedOn(over: Partial<RemoteWebDeps> = {}): Promise<{ w: RemoteWeb; port: number }> {
  const port = await freePort();
  setRemote({ enabled: false, port });
  const w = make(over);
  const s = await w.setEnabled(true);
  expect(s.error).toBeNull();
  expect(s.listening).toBe(true);
  return { w, port };
}

// ---- off ----------------------------------------------------------------

describe('RemoteWeb while off', () => {
  it('init with no remoteWeb setting: no file, no subscriptions, default port, config untouched', async () => {
    const before = await readFile(configPath, 'utf8');
    const w = make();
    await w.init();
    expect(w.status()).toEqual({
      enabled: false, port: 58490, listening: false, error: null, devices: [], code: null,
      serveCommand: 'tailscale serve --bg http://127.0.0.1:58490',
    });
    expect(existsSync(storeFile())).toBe(false);
    expect(sm.workCbs.size).toBe(0);
    expect(sm.mutCbs.size).toBe(0);
    // Turning off what is off writes nothing.
    await w.setEnabled(false);
    await w.shutdown();
    expect(await readFile(configPath, 'utf8')).toBe(before);
    expect(existsSync(storeFile())).toBe(false);
  });

  it('init with remoteWeb off: the port stays closed', async () => {
    const port = await freePort();
    setRemote({ enabled: false, port });
    const w = make();
    await w.init();
    expect(await canConnect(port)).toBe(false);
    expect(existsSync(storeFile())).toBe(false);
    expect(sm.workCbs.size + sm.mutCbs.size).toBe(0);
    expect(w.status().port).toBe(port);
  });

  it('newCode while off is refused; removeDevice finds nothing', async () => {
    const w = make();
    expect(() => w.newCode()).toThrow(RemoteOffError);
    expect(w.removeDevice('x')).toBeNull();
    expect(await w.key('t1', '1')).toMatchObject({ ok: false });
    expect(sm.writes).toEqual([]);
  });

  it('setPort while off only saves the port', async () => {
    const port = await freePort();
    const w = make();
    const s = await w.setPort(port);
    expect(s).toMatchObject({ enabled: false, port, listening: false, error: null });
    expect(savedRemote()).toEqual({ enabled: false, port });
    expect(await canConnect(port)).toBe(false);
    expect(existsSync(storeFile())).toBe(false);
    await expect(w.setPort(80)).rejects.toThrow();
    await expect(w.setPort(1.5)).rejects.toThrow();
  });
});

// ---- on / off ---------------------------------------------------------

describe('RemoteWeb on and off', () => {
  it('on: file made, port open, config saved; off: port closed, subscriptions gone, config saved', async () => {
    const { w, port } = await turnedOn();
    expect(existsSync(storeFile())).toBe(true);
    expect(await canConnect(port)).toBe(true);
    expect(savedRemote()).toEqual({ enabled: true, port });
    expect(config.remoteWeb).toEqual({ enabled: true, port });
    expect(sm.workCbs.size).toBe(1);
    expect(sm.mutCbs.size).toBe(1);
    expect(w.status()).toMatchObject({ enabled: true, port, listening: true, error: null, devices: [], code: null });

    const off = await w.setEnabled(false);
    expect(off).toMatchObject({ enabled: false, port, listening: false, error: null, devices: [], code: null });
    expect(await canConnect(port)).toBe(false);
    expect(sm.workCbs.size + sm.mutCbs.size).toBe(0);
    expect(savedRemote()).toEqual({ enabled: false, port });
    expect(config.remoteWeb).toEqual({ enabled: false, port });
  });

  it('init starts it when the setting is on, without saving anything', async () => {
    const port = await freePort();
    setRemote({ enabled: true, port });
    const before = await readFile(configPath, 'utf8');
    const w = make();
    await w.init();
    expect(w.status()).toMatchObject({ enabled: true, listening: true, port });
    expect(await canConnect(port)).toBe(true);
    expect(await readFile(configPath, 'utf8')).toBe(before);
  });

  it('a busy port: stays off with the reason, not saved as on', async () => {
    const port = await freePort();
    await occupy(port);
    setRemote({ enabled: false, port });
    const w = make();
    const s = await w.setEnabled(true);
    expect(s).toMatchObject({ enabled: false, listening: false, error: R_BUSY(port), devices: [] });
    expect(savedRemote()).toEqual({ enabled: false, port });
    expect(sm.workCbs.size + sm.mutCbs.size).toBe(0);
  });

  it('a busy port at start: init resolves, the reason shows, the setting stays on for the next start', async () => {
    const port = await freePort();
    await occupy(port);
    setRemote({ enabled: true, port });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const w = make();
    await w.init();
    expect(w.status()).toMatchObject({ enabled: true, listening: false, error: R_BUSY(port) });
    expect(savedRemote()).toEqual({ enabled: true, port });
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('an unreadable remote-web.json keeps it off and is left as it was', async () => {
    await writeFile(storeFile(), '{ not json "privateKey":"SECRET"');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { port } = { port: await freePort() };
    setRemote({ enabled: false, port });
    const w = make();
    const s = await w.setEnabled(true);
    expect(s).toMatchObject({ enabled: false, listening: false, error: R_UNREADABLE });
    expect(await readFile(storeFile(), 'utf8')).toBe('{ not json "privateKey":"SECRET"');
    expect(await canConnect(port)).toBe(false);
    for (const call of log.mock.calls) expect(String(call.join(' '))).not.toContain('SECRET');
  });

  it('setPort while on: the old port closes, the new one opens, the setting follows', async () => {
    const { w, port } = await turnedOn();
    const next = await freePort();
    const s = await w.setPort(next);
    expect(s).toMatchObject({ enabled: true, listening: true, port: next, error: null, serveCommand: `tailscale serve --bg http://127.0.0.1:${next}` });
    expect(await canConnect(port)).toBe(false);
    expect(await canConnect(next)).toBe(true);
    expect(savedRemote()).toEqual({ enabled: true, port: next });
    expect(sm.workCbs.size).toBe(1);
  });

  it('setPort while on to a busy port: keeps serving on the old port with the reason', async () => {
    const { w, port } = await turnedOn();
    const busy = await freePort();
    await occupy(busy);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await w.setPort(busy);
    expect(s).toMatchObject({ enabled: true, listening: true, port, error: R_BUSY(busy) });
    expect(await canConnect(port)).toBe(true);
    expect(savedRemote()).toEqual({ enabled: true, port });
    // Back to the port it serves on: nothing to do, the reason goes.
    expect(await w.setPort(port)).toMatchObject({ listening: true, port, error: null });
  });

  it('on in the settings but its port was busy at start: a new port starts it', async () => {
    const port = await freePort();
    await occupy(port);
    setRemote({ enabled: true, port });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const w = make();
    await w.init();
    expect(w.status()).toMatchObject({ listening: false, error: R_BUSY(port) });
    const next = await freePort();
    const s = await w.setPort(next);
    expect(s).toMatchObject({ enabled: true, listening: true, port: next, error: null });
    expect(savedRemote()).toEqual({ enabled: true, port: next });
    expect(sm.workCbs.size).toBe(1);
  });

  it('newCode while on shows the code; turning off drops it', async () => {
    const { w } = await turnedOn();
    const s = w.newCode();
    expect(s.code).toEqual({ code: expect.stringMatching(/^\d{6}$/), expiresAt: clock + 5 * 60_000 });
    expect(w.status().code).toEqual(s.code);
    await w.setEnabled(false);
    expect(w.status().code).toBeNull();
    expect(() => w.newCode()).toThrow(RemoteOffError);
  });

  it('removeDevice: gone from the list and its open socket is closed', async () => {
    const { w, port } = await turnedOn();
    const { cookie, id } = await pairDevice(w, port);
    expect(w.status().devices.map((d) => d.id)).toEqual([id]);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`, { headers: { origin: `http://127.0.0.1:${port}`, cookie } });
    const closed = new Promise<number>((r) => ws.on('close', (code: number) => r(code)));
    await new Promise<void>((r, j) => { ws.on('open', () => r()); ws.on('error', j); });
    const s = w.removeDevice(id);
    expect(s?.devices).toEqual([]);
    expect(await closed).toBe(KICKED);
    expect(w.removeDevice(id)).toBeNull();
  });

  it('turning off while a device is connected closes its socket', async () => {
    const { w, port } = await turnedOn();
    const { cookie } = await pairDevice(w, port);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`, { headers: { origin: `http://127.0.0.1:${port}`, cookie } });
    const closed = new Promise<void>((r) => ws.on('close', () => r()));
    await new Promise<void>((r, j) => { ws.on('open', () => r()); ws.on('error', j); });
    await w.setEnabled(false);
    await closed;
    // On again: the paired device is still there (the file is kept).
    const s = await w.setEnabled(true);
    expect(s.devices).toHaveLength(1);
  });

  it('two quick toggles end in the last state asked for', async () => {
    const port = await freePort();
    setRemote({ enabled: false, port });
    const w = make();
    const a = w.setEnabled(true);
    const b = w.setEnabled(false);
    const c = w.setEnabled(true);
    await Promise.all([a, b, c]);
    expect(w.status()).toMatchObject({ enabled: true, listening: true });
    expect(sm.workCbs.size).toBe(1);
    expect(await canConnect(port)).toBe(true);
  });
});

// ---- shutdown ----------------------------------------------------------

describe('RemoteWeb shutdown', () => {
  it('when off: resolves at once and writes nothing', async () => {
    const before = await readFile(configPath, 'utf8');
    const w = make();
    await w.init();
    const t0 = Date.now();
    await w.shutdown();
    expect(Date.now() - t0).toBeLessThan(100);
    expect(await readFile(configPath, 'utf8')).toBe(before);
    expect(existsSync(storeFile())).toBe(false);
  });

  it('when on: closes the port without saving, and resolves although a socket never answers', async () => {
    const { w, port } = await turnedOn();
    const { cookie } = await pairDevice(w, port);
    // A WebSocket peer that completes the upgrade by hand and never answers the close.
    const raw = connect(port, '127.0.0.1');
    sockets.push(raw);
    let got = '';
    let rawClosed = false;
    raw.setEncoding('latin1');
    raw.on('data', (c: string) => { got += c; });
    raw.on('close', () => { rawClosed = true; });
    await new Promise<void>((r) => raw.once('connect', () => r()));
    raw.write([
      'GET /api/events HTTP/1.1', `Host: 127.0.0.1:${port}`, `Origin: http://127.0.0.1:${port}`, `Cookie: ${cookie}`,
      'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
      '', '',
    ].join('\r\n'));
    await until(() => got.includes('101 Switching Protocols'));
    // And an HTTP request that never finishes its headers.
    const half = connect(port, '127.0.0.1');
    sockets.push(half);
    let halfClosed = false;
    half.on('close', () => { halfClosed = true; });
    half.on('error', () => {});
    raw.on('error', () => {});
    await new Promise<void>((r) => half.once('connect', () => r()));
    half.write(`GET /api/tabs HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`);

    const t0 = Date.now();
    await w.shutdown();
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(await canConnect(port)).toBe(false);
    // What was left open was cut, not left to the 30 s close or header timeouts.
    await until(() => rawClosed && halfClosed, 1000);
    expect(savedRemote()).toEqual({ enabled: true, port });
    expect(sm.workCbs.size + sm.mutCbs.size).toBe(0);
    // Nothing turns it back on after shutdown.
    await w.setEnabled(true);
    expect(w.status().listening).toBe(false);
  });
});

// ---- notifications -----------------------------------------------------

describe('RemoteWeb notifications', () => {
  async function withDevices() {
    const devs = seedDevices([
      { name: 'a', endpoint: `${FCM}aaa` },
      { name: 'b', endpoint: `${MOZ}bbb` },
      { name: 'evil', endpoint: 'https://evil.example.com/push' },
      { name: 'none', endpoint: null },
    ]);
    sm.rows = [row('t1', { tabLabel: 'api 서버' }), row('t2')];
    const on = await turnedOn();
    return { ...on, devs };
  }

  it('done while the PC is not in use: one push to each allowed target, name and state only', async () => {
    const { devs } = await withDevices();
    sm.setWork('t1', { state: 'working', since: 10 });
    expect(pushes).toEqual([]);
    sm.setWork('t1', { state: 'done', since: 20, runMs: 10 });
    await settle();
    expect(pushes.map((p) => p.req.url).sort()).toEqual([`${FCM}aaa`, `${MOZ}bbb`]);
    for (const p of pushes) {
      expect(p.timeoutMs).toBe(10_000);
      expect(p.req.headers['TTL']).toBe(String(12 * 3600));
      const dev = devs.find((d) => d.endpoint === p.req.url)!;
      expect(decrypt(p.req.body, dev.ua)).toEqual({ title: 'api 서버', body: '✓ 작업이 끝났습니다', tabId: 't1', tag: 't1' });
    }
    // The tab's name falls back to its folder.
    sm.setWork('t2', { state: 'input', since: 30 });
    await settle();
    expect(pushes).toHaveLength(4);
    expect(decrypt(pushes[2]!.req.body, devs.find((d) => d.endpoint === pushes[2]!.req.url)!.ua))
      .toEqual({ title: 't2', body: '! 확인이 필요합니다', tabId: 't2', tag: 't2' });
  });

  it('an unfinished stop is not news; the same stop finished is, once', async () => {
    await withDevices();
    sm.setWork('t1', { state: 'done', since: 20, background: 1, unfinished: true });
    await settle();
    expect(pushes).toEqual([]);
    sm.setWork('t1', { state: 'done', since: 20 });
    await settle();
    expect(pushes).toHaveLength(2);
    sm.setWork('t1', { state: 'done', since: 20 });
    await settle();
    expect(pushes).toHaveLength(2);
  });

  it('the same state and since again (a background count change) is not news', async () => {
    await withDevices();
    sm.setWork('t1', { state: 'done', since: 20 });
    await settle();
    expect(pushes).toHaveLength(2);
    sm.setWork('t1', { state: 'done', since: 20, background: 1 });
    await settle();
    expect(pushes).toHaveLength(2);
  });

  it('a tab already done before turning on is not news when only its background count changes', async () => {
    seedDevices([{ name: 'a', endpoint: `${FCM}aaa` }]);
    sm.rows = [row('t1')];
    sm.work.set('t1', { state: 'done', since: 5 });
    await turnedOn();
    sm.setWork('t1', { state: 'done', since: 5, background: 2 });
    await settle();
    expect(pushes).toEqual([]);
  });

  it('PC in use: held; looked at on the PC (visible, focused, in use): dropped', async () => {
    const { w } = await withDevices();
    host.inUse = true;
    sm.setWork('t1', { state: 'done', since: 20 });
    await settle();
    expect(pushes).toEqual([]);
    host.focused = true;
    visible.add('t1');
    w.tick();
    host.inUse = false;
    w.tick();
    await settle();
    expect(pushes).toEqual([]);
  });

  it('PC in use, never looked at: sent once the PC is not in use', async () => {
    const { w } = await withDevices();
    host.inUse = true;
    sm.setWork('t1', { state: 'done', since: 20 });
    visible.add('t1'); // visible but the window has no focus
    w.tick();
    await settle();
    expect(pushes).toEqual([]);
    host.inUse = false;
    w.tick();
    await settle();
    expect(pushes).toHaveLength(2);
    w.tick();
    await settle();
    expect(pushes).toHaveLength(2);
  });

  it('held, then the tab started working again: dropped', async () => {
    const { w } = await withDevices();
    host.inUse = true;
    sm.setWork('t1', { state: 'done', since: 20 });
    sm.setWork('t1', { state: 'working', since: 25 });
    host.inUse = false;
    w.tick();
    await settle();
    expect(pushes).toEqual([]);
  });

  it('410 clears the subscription; another failure logs the status only', async () => {
    const { w, devs } = await withDevices();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    pushResult = 410;
    sm.setWork('t1', { state: 'done', since: 20 });
    await settle();
    const pushOf = (id: string) => w.status().devices.find((d) => d.id === id)?.push;
    await until(() => pushOf(devs[0]!.id) === false && pushOf(devs[1]!.id) === false);
    const file = JSON.parse(await readFile(storeFile(), 'utf8')) as { devices: { id: string; push: unknown }[] };
    expect(file.devices.find((d) => d.id === devs[0]!.id)?.push).toBeNull();
    expect(file.devices.find((d) => d.id === devs[2]!.id)?.push).not.toBeNull(); // never sent to, never cleared

    // Subscribed again (as the phone would, here written while off), then a 500.
    await w.setEnabled(false);
    const store = new RemoteStore(storeFile(), () => clock);
    store.open();
    store.setPush(devs[0]!.id, { endpoint: `${FCM}again`, keys: devs[0]!.ua.keys });
    await w.setEnabled(true);
    pushResult = 500;
    sm.setWork('t1', { state: 'done', since: 30 });
    await settle();
    expect(pushes.at(-1)?.req.url).toBe(`${FCM}again`);
    const lines = log.mock.calls.map((c) => c.join(' '));
    expect(lines.some((l) => l.includes('500'))).toBe(true);
    for (const l of lines) {
      expect(l).not.toContain('fcm.googleapis.com');
      expect(l).not.toContain(devs[0]!.ua.keys.auth);
    }
    expect(w.status().devices.find((d) => d.id === devs[0]!.id)?.push).toBe(true);
  });

  it('a 410 that comes back after an off and on clears through the file as it is now', async () => {
    const devs = seedDevices([{ name: 'a', endpoint: `${FCM}aaa` }]);
    sm.rows = [row('t1')];
    const pending: { answer?: (status: number) => void } = {};
    const { w, port } = await turnedOn({
      sendPush: (req) => {
        pushes.push({ req, timeoutMs: 0 });
        return new Promise<number>((r) => { pending.answer = r; });
      },
    });
    sm.setWork('t1', { state: 'done', since: 20 });
    await settle();
    expect(pending.answer).toBeDefined();
    await w.setEnabled(false);
    await w.setEnabled(true);
    const { id: later } = await pairDevice(w, port, '나중 기기');
    pending.answer?.(410);
    await settle();
    const file = JSON.parse(await readFile(storeFile(), 'utf8')) as { devices: { id: string; push: unknown }[] };
    expect(file.devices.map((d) => d.id).sort()).toEqual([devs[0]!.id, later].sort());
    expect(file.devices.find((d) => d.id === devs[0]!.id)?.push).toBeNull();
  });

  it('a push service that cannot be reached, or a broken subscription, never escapes', async () => {
    const devs = seedDevices([{ name: 'a', endpoint: `${FCM}aaa` }, { name: 'bad', endpoint: `${FCM}bad` }]);
    const store = new RemoteStore(storeFile(), () => clock);
    store.open();
    store.setPush(devs[1]!.id, { endpoint: `${FCM}bad`, keys: { p256dh: 'AAAA', auth: 'BBBB' } });
    sm.rows = [row('t1')];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await turnedOn();
    pushResult = new Error('ECONNRESET');
    sm.setWork('t1', { state: 'done', since: 20 });
    await settle();
    expect(pushes.map((p) => p.req.url)).toEqual([`${FCM}aaa`]);
  });
});

// ---- push test -----------------------------------------------------------

describe('RemoteWeb pushTest', () => {
  it('answers each case for that device only', async () => {
    const devs = seedDevices([{ name: 'a', endpoint: `${FCM}aaa` }, { name: 'b', endpoint: `${MOZ}bbb` }, { name: 'none', endpoint: null }]);
    const { w } = await turnedOn();
    const [a, b, none] = devs as [typeof devs[0], typeof devs[0], typeof devs[0]];

    expect(await w.pushTest(none.id)).toEqual({ ok: false, reason: R_NO_SUB });
    expect(pushes).toEqual([]);

    expect(await w.pushTest(a.id)).toEqual({ ok: true });
    expect(pushes.map((p) => p.req.url)).toEqual([`${FCM}aaa`]);
    expect(decrypt(pushes[0]!.req.body, a.ua)).toEqual({ title: 'AI Explorer', body: '시험 알림입니다', tabId: null, tag: 'test' });

    pushResult = 500;
    expect(await w.pushTest(a.id)).toEqual({ ok: false, reason: '푸시 서비스가 거절했습니다(500)' });
    pushResult = new Error('timeout');
    expect(await w.pushTest(a.id)).toEqual({ ok: false, reason: R_UNREACHABLE });

    pushResult = 404;
    expect(await w.pushTest(b.id)).toEqual({ ok: false, reason: R_EXPIRED });
    expect(w.status().devices.find((d) => d.id === b.id)?.push).toBe(false);
    expect(w.status().devices.find((d) => d.id === a.id)?.push).toBe(true);
    expect(await w.pushTest(b.id)).toEqual({ ok: false, reason: R_NO_SUB });
  });

  it('never posts to an address outside the browser push services', async () => {
    const devs = seedDevices([{ name: 'evil', endpoint: 'https://192.168.0.10/push' }]);
    const { w } = await turnedOn();
    expect(await w.pushTest(devs[0]!.id)).toEqual({ ok: false, reason: R_EXPIRED });
    expect(pushes).toEqual([]);
  });
});

// ---- keys, instructions, the tab list -----------------------------------

describe('RemoteWeb keys and instructions', () => {
  it('a key goes in as its bytes, and counts as the remote web\'s own afterwards (in the daemon\'s clock)', async () => {
    // The session manager's clock runs 5 s ahead of the remote web's: the
    // key must be recorded as the session manager stamped it.
    const skew = 5000;
    sm = new FakeSm(() => clock + skew);
    sm.rows = [row('t1')];
    sm.work.set('t1', { state: 'input', since: 1 });
    const { w } = await turnedOn();
    expect(w.key('t1', '1')).toEqual({ ok: true });
    expect(sm.writes).toEqual([['t1', '1']]);
    clock += 1000; // well inside the 2-minute typing window
    expect(w.key('t1', 'enter')).toEqual({ ok: true });
    expect(sm.writes.at(-1)).toEqual(['t1', '\r']);
    expect(w.listTabs()[0]).toMatchObject({ id: 't1', canKeys: true });
    // The PC types after it: that blocks.
    clock += 1000;
    sm.keyed.set('t1', clock + skew);
    expect(w.key('t1', '2')).toEqual({ ok: false, reason: 'PC에서 방금 입력한 내용이 있습니다' });
    expect(sm.writes).toHaveLength(2);
  });

  it('while working only Esc goes in (to stop the work)', async () => {
    sm.rows = [row('t1')];
    sm.work.set('t1', { state: 'working', since: 1 });
    const { w } = await turnedOn();
    expect(w.key('t1', '1')).toEqual({ ok: false, reason: '작업 중입니다. 끝난 뒤 보낼 수 있습니다' });
    expect(w.key('t1', 'enter')).toEqual({ ok: false, reason: '작업 중입니다. 끝난 뒤 보낼 수 있습니다' });
    expect(sm.writes).toEqual([]);
    expect(w.listTabs()[0]).toMatchObject({ canKeys: false, canEsc: true });
    expect(w.key('t1', 'esc')).toEqual({ ok: true });
    expect(sm.writes).toEqual([['t1', '\x1b']]);
  });

  it('a schedule pasting into the tab blocks Esc too; one only watching its work does not', async () => {
    sm.rows = [row('t1')];
    sm.work.set('t1', { state: 'working', since: 1 });
    const { w } = await turnedOn();
    sched.hold.set('t1', 'using');
    expect(w.key('t1', 'esc')).toEqual({ ok: false, reason: '예약이 이 탭을 쓰는 중입니다' });
    expect(w.listTabs()[0]).toMatchObject({ canEsc: false });
    sched.hold.set('t1', 'watching');
    expect(w.listTabs()[0]).toMatchObject({ canKeys: false, canEsc: true });
    expect(w.key('t1', 'esc')).toEqual({ ok: true });
    expect(sm.writes).toEqual([['t1', '\x1b']]);
  });

  it('Esc goes as the win32 key event on Windows, and the daemon counts it as a key', async () => {
    expect(userKeys(WIN32_ESCAPE)).not.toBe('');
    sm.rows = [row('t1')];
    sm.work.set('t1', { state: 'input', since: 1 });
    const { w } = await turnedOn({ win32Input: true });
    expect(w.key('t1', 'esc')).toEqual({ ok: true });
    expect(sm.writes).toEqual([['t1', WIN32_ESCAPE]]);
  });

  it('an instruction goes through the schedule service with the remote web\'s last key time', async () => {
    sm.rows = [row('t1')];
    sm.work.set('t1', { state: 'idle', since: 1 });
    const { w } = await turnedOn();
    expect(await w.instruct('t1', 'hello')).toEqual({ ok: true });
    expect(sched.delivered).toEqual([['t1', 'hello', null]]);
    w.key('t1', '1');
    sched.block = '승인·질문을 기다리는 중입니다. 번호를 입력해 보내세요';
    expect(await w.instruct('t1', 'again')).toEqual({ ok: false, reason: sched.block });
    expect(sched.delivered.at(-1)).toEqual(['t1', 'again', clock]);
  });

  it('waiting for an approval or a question, the box sends one key as the answer, with no Enter', async () => {
    sm.rows = [row('t1'), row('c1', { tool: 'codex' })];
    sm.work.set('t1', { state: 'input', since: 1 });
    sched.block = '승인·질문을 기다리는 중입니다. 번호를 입력해 보내세요';
    const { w } = await turnedOn();
    expect(w.listTabs()[0]).toMatchObject({ id: 't1', state: 'input', canInstruct: true, reason: null });
    // A menu choice: that key alone, not through the schedule service.
    expect(await w.instruct('t1', ' 1 ')).toEqual({ ok: true });
    expect(sm.writes).toEqual([['t1', '1']]);
    expect(sched.delivered).toEqual([]);
    // Anything but one key is refused (an instruction written while the tab
    // worked must not go out as an answer), nothing typed.
    const bad = { ok: false, reason: '승인·질문에는 번호 같은 한 글자만 보낼 수 있습니다' };
    expect(await w.instruct('t1', '다른 방법으로 해')).toEqual(bad);
    expect(await w.instruct('t1', '12')).toEqual(bad);
    expect(await w.instruct('t1', '가')).toEqual(bad);
    expect(await w.instruct('t1', '\x1b')).toEqual(bad);
    expect(sm.writes).toHaveLength(1);
    // The key rules hold: the PC typed just now.
    sm.keyed.set('t1', clock + 1);
    clock += 2;
    expect(await w.instruct('t1', '2')).toEqual({ ok: false, reason: 'PC에서 방금 입력한 내용이 있습니다' });
    expect(w.listTabs()[0]).toMatchObject({ canInstruct: false, reason: 'PC에서 방금 입력한 내용이 있습니다' });
    expect(sm.writes).toHaveLength(1);
  });

  it('a key pressed over a draft the PC typed does not make that draft the remote web\'s own', async () => {
    const R_DRAFT = 'PC 입력창에 쓰다 만 글이 있습니다';
    sm.rows = [row('t1')];
    sm.work.set('t1', { state: 'input', since: 1 });
    sm.drafts.add('t1'); // the PC typed, then left
    sm.keyed.set('t1', clock - 10 * 60_000);
    const { w } = await turnedOn();
    expect(w.key('t1', '3')).toEqual({ ok: true }); // a question: keys go in despite the draft
    sm.work.set('t1', { state: 'idle', since: 2 });
    // The draft is still the PC's: no instruction, no more keys.
    expect(await w.instruct('t1', 'next')).toEqual({ ok: false, reason: R_DRAFT });
    expect(sched.delivered).toEqual([]);
    expect(w.key('t1', '1')).toEqual({ ok: false, reason: R_DRAFT });
    expect(w.listTabs()[0]).toMatchObject({ canInstruct: false, canKeys: false, canEsc: false, reason: R_DRAFT });
    // The PC sent or cleared it: the remote web may go on.
    sm.drafts.delete('t1');
    expect(w.listTabs()[0]).toMatchObject({ canInstruct: true, canKeys: true });
    expect(await w.instruct('t1', 'next')).toEqual({ ok: true });
  });

  it('a draft the remote web typed itself stays its own', async () => {
    sm.rows = [row('t1')];
    sm.work.set('t1', { state: 'idle', since: 1 });
    const { w } = await turnedOn();
    expect(w.key('t1', '1')).toEqual({ ok: true });
    sm.drafts.add('t1');
    expect(w.key('t1', '2')).toEqual({ ok: true });
    expect(await w.instruct('t1', 'x')).toEqual({ ok: true });
  });

  it('the tab list names tabs and groups them', async () => {
    sm.rows = [row('t1', { tabLabel: '이름', groupId: 'g1', groupSlot: 0 }), row('t2', { tool: 'shell', tabOrder: 2 })];
    const { w } = await turnedOn({ groups: () => [{ id: 'g1', name: '그룹', layout: 'two', sortOrder: 1 }] });
    expect(w.listTabs().map((t) => [t.id, t.name, t.group?.name ?? null, t.ai])).toEqual([
      ['t1', '이름', '그룹', true],
      ['t2', 't2', null, false],
    ]);
  });
});

describe('RemoteWeb tab changes', () => {
  it('fires on mutations and work changes, and on a tick only when the list changed', async () => {
    sm.rows = [row('t1')];
    sm.work.set('t1', { state: 'idle', since: 1 });
    const { w } = await turnedOn();
    let fired = 0;
    const off = w.onTabsChanged(() => { fired++; });
    w.tick();
    expect(fired).toBe(0);
    // The PC types: canKeys/canInstruct change with no event.
    sm.keyed.set('t1', clock);
    sched.block = 'PC에서 방금 입력한 내용이 있습니다';
    w.tick();
    expect(fired).toBe(1);
    w.tick();
    expect(fired).toBe(1);
    // The typing window passes.
    clock += 3 * 60_000;
    sched.block = null;
    w.tick();
    expect(fired).toBe(2);
    sm.mutate();
    expect(fired).toBe(3);
    sm.setWork('t1', { state: 'working', since: 2 });
    expect(fired).toBe(4);
    off();
    sm.mutate();
    expect(fired).toBe(4);
  });
});

describe('pickRemoteDist', () => {
  it('takes the first folder that has index.html, else null', async () => {
    const a = join(root, 'a');
    const b = join(root, 'b');
    const c = join(root, 'c');
    await mkdir(a);
    await mkdir(b);
    await writeFile(join(b, 'index.html'), '<!doctype html>');
    expect(pickRemoteDist([join(root, 'missing'), a, b, c])).toBe(b);
    expect(pickRemoteDist([a, c])).toBeNull();
  });
});
