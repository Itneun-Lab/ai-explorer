import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import WebSocket from 'ws';
import type { FastifyInstance } from 'fastify';
import { buildRemoteServer, staticFile, KICKED, type RemoteServerDeps, type ScreenMsg } from './server.js';
import { RemoteStore, IDLE_LIMIT_MS } from './remoteStore.js';
import { PairingCodes, hashToken, CODE_TTL_MS } from './pairing.js';
import { COOKIE } from './guards.js';
import type { RemoteTab } from './tabAccess.js';

const PORT = 58490;
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://${HOST}`;
const H = { host: HOST, origin: ORIGIN };
const CODE = '123456';

const R_WRONG = '코드가 맞지 않습니다';
const R_LOCKED = '5번 틀려 이 코드는 무효입니다. PC에서 새 코드를 만드세요';
const R_EXPIRED = '코드가 만료되었습니다. PC에서 새 코드를 만드세요';
const R_NONE = 'PC 설정 › 원격 웹에서 기기 추가를 눌러 코드를 만드세요';

const TABS: RemoteTab[] = [
  { id: 't1', name: 'proj', tool: 'claude', ai: true, group: null, state: 'idle', canInstruct: true, canKeys: true, canEsc: true, reason: null, workAt: null },
];

let dir: string;
let staticDir: string;
let clock: number;
const apps: FastifyInstance[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aie-remote-srv-'));
  staticDir = join(dir, 'static');
  await mkdir(join(staticDir, 'assets'), { recursive: true });
  await writeFile(join(staticDir, 'index.html'), '<!doctype html><title>remote</title>');
  await writeFile(join(staticDir, 'sw.js'), 'self.addEventListener("push", () => {});');
  await writeFile(join(staticDir, 'manifest.webmanifest'), '{"name":"AI Explorer"}');
  await writeFile(join(staticDir, 'assets', 'app-1a2b.js'), 'console.log(1)');
  await writeFile(join(staticDir, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(join(staticDir, 'data.bin'), 'x');
  // Outside the static folder: must never be served.
  await writeFile(join(dir, 'package.json'), '{"name":"secret-outside"}');
  await mkdir(join(dir, 'static-evil'));
  await writeFile(join(dir, 'static-evil', 'secret.txt'), 'secret-sibling');
  clock = 1_000_000;
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  await rm(dir, { recursive: true, force: true });
});

interface Watcher { id: string; send: (m: ScreenMsg) => void; end: () => void; stopped: number }

function setup(over: Partial<RemoteServerDeps> = {}) {
  const store = new RemoteStore(join(dir, 'remote-web.json'), () => clock);
  store.open();
  const codes = new PairingCodes(() => clock, () => 123456);
  const tabListeners = new Set<() => void>();
  const watchers: Watcher[] = [];
  const calls = { instruct: [] as [string, string][], key: [] as [string, string][], pushTest: [] as string[] };
  const deps: RemoteServerDeps = {
    port: PORT,
    store,
    codes,
    listTabs: () => TABS,
    watchScreen: (id, send, end) => {
      if (id === 'none') return null;
      const w: Watcher = { id, send, end, stopped: 0 };
      watchers.push(w);
      send({ t: 'size', cols: 80, rows: 24 });
      send({ t: 'data', d: 'hello' });
      send({ t: 'ready' });
      return () => { w.stopped++; };
    },
    instruct: async (id, text) => { calls.instruct.push([id, text]); return { ok: true }; },
    key: (id, key) => { calls.key.push([id, key]); return { ok: true }; },
    onTabsChanged: (cb) => { tabListeners.add(cb); return () => { tabListeners.delete(cb); }; },
    pushTest: async (id) => { calls.pushTest.push(id); return { ok: true }; },
    staticDir,
    now: () => Date.now(),
    ...over,
  };
  const built = buildRemoteServer(deps);
  apps.push(built.app);
  return {
    ...built, store, codes, calls, watchers, tabListeners,
    fireTabsChanged: (): void => { for (const cb of [...tabListeners]) cb(); },
  };
}
type Srv = ReturnType<typeof setup>;

function tokenOf(setCookie: string | string[] | undefined): string {
  const first = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0]!;
  expect(first.startsWith(`${COOKIE}=`)).toBe(true);
  return first.slice(COOKIE.length + 1);
}

async function pair(s: Srv, name = '내 휴대폰'): Promise<{ cookie: string; token: string; id: string }> {
  s.codes.issue();
  const res = await s.app.inject({ method: 'POST', url: '/api/pair', headers: H, payload: { code: CODE, name } });
  expect(res.statusCode).toBe(200);
  const token = tokenOf(res.headers['set-cookie']);
  const dev = s.store.findByTokenHash(hashToken(token));
  expect(dev).not.toBeNull();
  return { cookie: `${COOKIE}=${token}`, token, id: dev!.id };
}

const tryPair = (s: Srv, payload: unknown) =>
  s.app.inject({ method: 'POST', url: '/api/pair', headers: H, payload: payload as Record<string, unknown> });

async function listen(s: Srv): Promise<number> {
  await s.app.listen({ host: '127.0.0.1', port: 0 });
  return (s.app.server.address() as { port: number }).port;
}

/** A GET sent as is: inject() runs the URL through `new URL`, which removes `..`. */
function rawGet(port: number, path: string, headers: Record<string, string> = { host: HOST }):
  Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const r = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    r.on('error', reject);
    r.end();
  });
}

function rawSocket(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(port, '127.0.0.1', () => { sock.write(text); });
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (c: string) => { buf += c; });
    sock.on('end', () => resolve(buf));
    sock.on('error', reject);
  });
}

interface Conn { ws: WebSocket; msgs: Record<string, unknown>[]; opened: Promise<void>; closed: Promise<number> }

function wsConnect(port: number, path: string, headers: Record<string, string>): Conn {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  const msgs: Record<string, unknown>[] = [];
  ws.on('message', (m: Buffer) => { msgs.push(JSON.parse(m.toString()) as Record<string, unknown>); });
  const closed = new Promise<number>((resolve) => { ws.on('close', (code: number) => resolve(code)); });
  const opened = new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', (e) => reject(e));
  });
  opened.catch(() => {});
  return { ws, msgs, opened, closed };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await sleep(10);
  }
}

describe('request checks', () => {
  it('421 without a Host, with a foreign Host, or with another port', async () => {
    const s = setup();
    for (const host of ['evil.example:58490', '127.0.0.1:3000', 'localhost', 'x.ts.net.evil.example']) {
      const res = await s.app.inject({ method: 'GET', url: '/api/tabs', headers: { host } });
      expect(res.statusCode).toBe(421);
      expect(res.json()).toEqual({ error: 'host' });
    }
    // inject() always fills in a Host, so "no Host at all" needs a raw HTTP/1.0 request.
    const port = await listen(s);
    for (const path of ['/api/tabs', '/', '/api/pair']) {
      const raw = await rawSocket(port, `GET ${path} HTTP/1.0\r\n\r\n`);
      expect(raw.startsWith('HTTP/1.1 421')).toBe(true);
    }
  });

  it('403 for a POST without an Origin or from a foreign one, before anything else', async () => {
    const s = setup();
    s.codes.issue();
    const body = { code: CODE, name: 'x' };
    const none = await s.app.inject({ method: 'POST', url: '/api/pair', headers: { host: HOST }, payload: body });
    expect(none.statusCode).toBe(403);
    expect(none.json()).toEqual({ error: 'origin' });
    for (const origin of ['https://evil.example', 'http://127.0.0.1:3000', 'null']) {
      const res = await s.app.inject({ method: 'POST', url: '/api/pair', headers: { host: HOST, origin }, payload: body });
      expect(res.statusCode).toBe(403);
    }
    // The code was not touched by any of them.
    expect((await tryPair(s, body)).statusCode).toBe(200);
    // A paired device from a foreign origin is refused as well.
    const { cookie, id } = await pair(s);
    const out = await s.app.inject({ method: 'POST', url: '/api/logout', headers: { host: HOST, origin: 'https://evil.example', cookie } });
    expect(out.statusCode).toBe(403);
    expect(s.store.get(id)).not.toBeNull();
  });

  it('401 without the cookie or with a token nobody holds', async () => {
    const s = setup();
    for (const cookie of [undefined, `${COOKIE}=nope`, `other=1`, `${COOKIE}=`]) {
      const res = await s.app.inject({ method: 'GET', url: '/api/tabs', headers: { host: HOST, ...(cookie ? { cookie } : {}) } });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'auth' });
    }
  });

  it('%-escaped API paths still need the cookie (the router decodes them)', async () => {
    const s = setup();
    for (const url of ['/%61pi/me', '/api/%6de', '/%61%70%69/tabs', '/api/tabs/t1/%6bey']) {
      const res = url.endsWith('ey')
        ? await s.app.inject({ method: 'POST', url, headers: H, payload: { key: '1' } })
        : await s.app.inject({ method: 'GET', url, headers: H });
      expect(res.statusCode, url).toBe(401);
    }
    expect(s.calls.key).toEqual([]);
    const { cookie } = await pair(s);
    const ok = await s.app.inject({ method: 'GET', url: '/%61pi/me', headers: { ...H, cookie } });
    expect(ok.statusCode).toBe(200);
  });

  it('unmatched requests go through the checks too', async () => {
    const s = setup();
    const foreign = await s.app.inject({ method: 'POST', url: '/api/settings', headers: { host: 'evil.example', origin: 'http://evil.example' } });
    expect(foreign.statusCode).toBe(421);
    const noAuth = await s.app.inject({ method: 'POST', url: '/api/settings', headers: H, payload: {} });
    expect(noAuth.statusCode).toBe(401);
  });

  it('records the visit on the device', async () => {
    const s = setup();
    const { cookie, id } = await pair(s);
    clock = 2_000_000;
    await s.app.inject({ method: 'GET', url: '/api/me', headers: { host: HOST, cookie } });
    expect(s.store.get(id)?.lastSeenAt).toBe(2_000_000);
  });

  it('security headers on every answer, and no-store on the API', async () => {
    const s = setup();
    const { cookie } = await pair(s);
    const answers = [
      await s.app.inject({ method: 'GET', url: '/', headers: { host: HOST } }),
      await s.app.inject({ method: 'GET', url: '/api/tabs', headers: { host: HOST, cookie } }),
      await s.app.inject({ method: 'GET', url: '/api/tabs', headers: { host: 'evil.example' } }),
      await s.app.inject({ method: 'GET', url: '/api/tabs', headers: { host: HOST } }),
      await s.app.inject({ method: 'GET', url: '/api/settings', headers: { host: HOST, cookie } }),
      await tryPair(s, { code: 'abc', name: 'x' }),
      await s.app.inject({ method: 'GET', url: '/missing.js', headers: { host: HOST } }),
    ];
    expect(answers.map((a) => a.statusCode)).toEqual([200, 200, 421, 401, 404, 400, 404]);
    for (const a of answers) {
      expect(a.headers['x-content-type-options']).toBe('nosniff');
      expect(a.headers['referrer-policy']).toBe('no-referrer');
      expect(a.headers['x-frame-options']).toBe('DENY');
    }
    for (const a of answers.slice(1, 6)) expect(a.headers['cache-control']).toBe('no-store');
  });
});

describe('pairing', () => {
  it('a right code gives an HttpOnly, Secure, SameSite=Strict cookie and the store keeps only its hash', async () => {
    const s = setup();
    s.codes.issue();
    const res = await tryPair(s, { code: CODE, name: '내 휴대폰' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, name: '내 휴대폰' });
    const set = String(res.headers['set-cookie']);
    expect(set).toContain('HttpOnly');
    expect(set).toContain('Secure');
    expect(set).toContain('SameSite=Strict');
    const token = tokenOf(res.headers['set-cookie']);
    expect(token.length).toBeGreaterThanOrEqual(40);
    const file = await readFile(join(dir, 'remote-web.json'), 'utf8');
    expect(file).not.toContain(token);
    expect(file).toContain(hashToken(token));
    expect(JSON.stringify(s.store.list())).not.toContain(token);

    const me = await s.app.inject({ method: 'GET', url: '/api/me', headers: { host: HOST, cookie: `${COOKIE}=${token}` } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({ id: expect.any(String), name: '내 휴대폰', push: false });
  });

  it('the stored name is what comes back (trimmed)', async () => {
    const s = setup();
    s.codes.issue();
    const res = await tryPair(s, { code: CODE, name: '  탭 보기  ' });
    expect(res.json()).toEqual({ ok: true, name: '탭 보기' });
  });

  it('wrong codes: 4 times wrong, the 5th voids the code, then there is none', async () => {
    const s = setup();
    s.codes.issue();
    for (let i = 0; i < 4; i++) {
      const res = await tryPair(s, { code: '000000', name: 'x' });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ ok: false, reason: R_WRONG });
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect((await tryPair(s, { code: '000000', name: 'x' })).json()).toEqual({ ok: false, reason: R_LOCKED });
    expect((await tryPair(s, { code: CODE, name: 'x' })).json()).toEqual({ ok: false, reason: R_NONE });
    expect(s.store.list()).toEqual([]);
  });

  it('an expired code and no code at all', async () => {
    const s = setup();
    expect((await tryPair(s, { code: CODE, name: 'x' })).json()).toEqual({ ok: false, reason: R_NONE });
    s.codes.issue();
    clock += CODE_TTL_MS;
    const res = await tryPair(s, { code: CODE, name: 'x' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ ok: false, reason: R_EXPIRED });
  });

  it('a malformed body is refused without counting as a try', async () => {
    const s = setup();
    s.codes.issue();
    const bad: unknown[] = [
      { code: 'abc', name: 'x' }, { code: '12345', name: 'x' }, { code: '1234567', name: 'x' },
      { code: 123456, name: 'x' }, { code: `${CODE}\n`, name: 'x' }, { code: '12345a', name: 'x' },
      { code: CODE }, { code: CODE, name: '' }, { code: CODE, name: 'x'.repeat(41) },
      { code: CODE, name: 'x', extra: 1 }, { name: 'x' },
    ];
    for (const payload of bad) {
      const res = await tryPair(s, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    const text = await s.app.inject({ method: 'POST', url: '/api/pair', headers: { ...H, 'content-type': 'text/plain' }, payload: CODE });
    expect(text.statusCode).toBe(415);
    const res = await tryPair(s, { code: CODE, name: '마지막' });
    expect(res.statusCode).toBe(200);
    expect(s.store.list().map((d) => d.name)).toEqual(['마지막']);
  });
});

describe('API', () => {
  it('/api/tabs lists the tabs', async () => {
    const s = setup();
    const { cookie } = await pair(s);
    const res = await s.app.inject({ method: 'GET', url: '/api/tabs', headers: { host: HOST, cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ tabs: TABS });
  });

  it('instruct: 200 when sent, 409 with the reason when refused', async () => {
    const s = setup();
    const { cookie } = await pair(s);
    const ok = await s.app.inject({ method: 'POST', url: '/api/tabs/t1/instruct', headers: { ...H, cookie }, payload: { text: '고쳐 줘' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true });
    expect(s.calls.instruct).toEqual([['t1', '고쳐 줘']]);
    const long = await s.app.inject({ method: 'POST', url: '/api/tabs/t1/instruct', headers: { ...H, cookie }, payload: { text: 'a'.repeat(8000) } });
    expect(long.statusCode).toBe(200);

    const reason = '작업 중입니다. 끝난 뒤 보낼 수 있습니다';
    const s2 = setup({ instruct: async () => ({ ok: false, reason }) });
    const c2 = await pair(s2);
    const no = await s2.app.inject({ method: 'POST', url: '/api/tabs/t1/instruct', headers: { ...H, cookie: c2.cookie }, payload: { text: 'x' } });
    expect(no.statusCode).toBe(409);
    expect(no.json()).toEqual({ ok: false, reason });
  });

  it('instruct: a bad body is 400 and never reaches the tab', async () => {
    const s = setup();
    const { cookie } = await pair(s);
    for (const payload of [{ text: '' }, { text: 'a'.repeat(8001) }, {}, { text: 5 }, { text: 'x', more: 1 }]) {
      const res = await s.app.inject({ method: 'POST', url: '/api/tabs/t1/instruct', headers: { ...H, cookie }, payload });
      expect(res.statusCode).toBe(400);
    }
    const tooBig = await s.app.inject({ method: 'POST', url: '/api/tabs/t1/instruct', headers: { ...H, cookie }, payload: { text: 'a'.repeat(70 * 1024) } });
    expect(tooBig.statusCode).toBe(413);
    expect(s.calls.instruct).toEqual([]);
  });

  it('instruct: a failure is 500 with a plain reason, logged without the text', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const s = setup({ instruct: async () => { throw new Error('pty gone'); } });
      const { cookie } = await pair(s);
      const res = await s.app.inject({ method: 'POST', url: '/api/tabs/t1/instruct', headers: { ...H, cookie }, payload: { text: 'top-secret-prompt' } });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ ok: false, reason: '보내지 못했습니다' });
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(String(errSpy.mock.calls[0]?.[0])).not.toContain('top-secret-prompt');
    } finally { errSpy.mockRestore(); }
  });

  it('key: only the five keys; 409 passes the reason on', async () => {
    const s = setup();
    const { cookie } = await pair(s);
    for (const key of ['1', '2', '3', 'enter', 'esc']) {
      const res = await s.app.inject({ method: 'POST', url: '/api/tabs/t1/key', headers: { ...H, cookie }, payload: { key } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
    }
    expect(s.calls.key.map(([, k]) => k)).toEqual(['1', '2', '3', 'enter', 'esc']);
    for (const key of ['4', 'x', 'ESC', '', 1, '\x1b', 'enter\r']) {
      const res = await s.app.inject({ method: 'POST', url: '/api/tabs/t1/key', headers: { ...H, cookie }, payload: { key } });
      expect(res.statusCode).toBe(400);
    }
    expect(s.calls.key).toHaveLength(5);

    const reason = 'PC에서 방금 입력한 내용이 있습니다';
    const s2 = setup({ key: () => ({ ok: false, reason }) });
    const c2 = await pair(s2);
    const no = await s2.app.inject({ method: 'POST', url: '/api/tabs/t1/key', headers: { ...H, cookie: c2.cookie }, payload: { key: 'esc' } });
    expect(no.statusCode).toBe(409);
    expect(no.json()).toEqual({ ok: false, reason });
  });

  it('push: public key, https-only subscription, test notification', async () => {
    const s = setup();
    const { cookie, id } = await pair(s);
    const key = await s.app.inject({ method: 'GET', url: '/api/push/key', headers: { host: HOST, cookie } });
    expect(key.json()).toEqual({ publicKey: s.store.vapid().publicKey });

    const keys = { p256dh: 'BPub_key-1', auth: 'au_th' };
    const badEndpoints = ['http://push.example/1', 'https://', 'ftp://push.example/1', 'push.example/1',
      `https://push.example/${'a'.repeat(2048)}`, 'https://user:pw@push.example/1',
      // Only known push services: not an address of the device's choosing.
      'https://push.example/1', 'https://192.168.0.10/x', 'https://my-pc.tail1a2b.ts.net/x', 'https://fcm.googleapis.com:8443/x',
      'https://fcm.googleapis.com.evil.example/x', 'https://evilfcm.googleapis.com/x'];
    for (const endpoint of badEndpoints) {
      const res = await s.app.inject({ method: 'POST', url: '/api/push/subscribe', headers: { ...H, cookie }, payload: { subscription: { endpoint, keys } } });
      expect(res.statusCode, endpoint).toBe(400);
    }
    const noKeys = await s.app.inject({ method: 'POST', url: '/api/push/subscribe', headers: { ...H, cookie }, payload: { subscription: { endpoint: 'https://push.example/1' } } });
    expect(noKeys.statusCode).toBe(400);
    expect(noKeys.json()).toEqual({ ok: false, reason: '브라우저가 보낸 알림 등록 정보의 형식이 맞지 않습니다' });
    // An unknown push service is named by its host only (the path is the subscription's secret).
    const unknown = await s.app.inject({ method: 'POST', url: '/api/push/subscribe', headers: { ...H, cookie }, payload: { subscription: { endpoint: 'https://push.example/secret-token', keys } } });
    expect(unknown.json()).toEqual({ ok: false, reason: '이 브라우저의 알림 서비스(push.example)는 아직 받지 않습니다. 이 주소를 알려 주세요' });
    expect(unknown.body).not.toContain('secret-token');
    expect(s.store.get(id)?.push).toBeNull();

    // What a browser's PushSubscription.toJSON() gives, expirationTime included.
    const sub = { endpoint: 'https://jmt17.google.com/fcm/send/abc', expirationTime: null, keys };
    const ok = await s.app.inject({ method: 'POST', url: '/api/push/subscribe', headers: { ...H, cookie }, payload: { subscription: sub } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true });
    expect(s.store.get(id)?.push).toEqual({ endpoint: sub.endpoint, keys });
    const me = await s.app.inject({ method: 'GET', url: '/api/me', headers: { host: HOST, cookie } });
    expect(me.json()).toMatchObject({ push: true });

    // The client may POST with the JSON header and no body.
    const test = await s.app.inject({ method: 'POST', url: '/api/push/test', headers: { ...H, cookie, 'content-type': 'application/json' } });
    expect(test.statusCode).toBe(200);
    expect(test.json()).toEqual({ ok: true });
    expect(s.calls.pushTest).toEqual([id]);
  });

  it('logout removes the device, clears the cookie, and the token stops working', async () => {
    const s = setup();
    const { cookie, id } = await pair(s);
    const res = await s.app.inject({ method: 'POST', url: '/api/logout', headers: { ...H, cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(String(res.headers['set-cookie'])).toContain('Max-Age=0');
    expect(s.store.get(id)).toBeNull();
    const me = await s.app.inject({ method: 'GET', url: '/api/me', headers: { host: HOST, cookie } });
    expect(me.statusCode).toBe(401);
  });

  it('nothing outside the remote API is reachable, even with the cookie', async () => {
    const s = setup();
    const { cookie } = await pair(s);
    const tries: [string, string][] = [
      ['GET', '/api/settings'], ['PUT', '/api/settings'], ['GET', '/api/sessions'], ['POST', '/api/sessions'],
      ['GET', '/api/remote'], ['PUT', '/api/remote'], ['POST', '/api/remote/code'], ['DELETE', '/api/remote/devices/x'],
      ['GET', '/api/pair'], ['GET', '/api/health'], ['POST', '/api/shutdown'], ['GET', '/api/tabs/t1/instruct'],
      ['GET', '/api/'], ['GET', '/api'], ['GET', '/ws'],
      // The desktop's tab info (cwd, command line, log folder): its own app only.
      ['GET', '/api/sessions/t1/info'], ['GET', '/api/tabs/t1/info'],
    ];
    for (const [method, url] of tries) {
      const res = await s.app.inject({ method: method as 'GET', url, headers: { ...H, cookie }, ...(method === 'GET' ? {} : { payload: {} }) });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
  });
});

describe('static files', () => {
  it('serves the app without a cookie, with types and caching by file', async () => {
    const s = setup();
    const index = await s.app.inject({ method: 'GET', url: '/', headers: { host: HOST } });
    expect(index.statusCode).toBe(200);
    expect(index.body).toContain('<title>remote</title>');
    expect(index.headers['content-type']).toMatch(/^text\/html/);
    expect(index.headers['cache-control']).toBe('no-cache');

    const js = await s.app.inject({ method: 'GET', url: '/assets/app-1a2b.js', headers: { host: HOST } });
    expect(js.statusCode).toBe(200);
    expect(js.headers['content-type']).toMatch(/^text\/javascript/);
    expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable');

    const sw = await s.app.inject({ method: 'GET', url: '/sw.js', headers: { host: HOST } });
    expect(sw.headers['service-worker-allowed']).toBe('/');
    expect(sw.headers['cache-control']).toBe('no-cache');

    const types: [string, string][] = [
      ['/manifest.webmanifest', 'application/manifest+json'], ['/icon.png', 'image/png'], ['/data.bin', 'application/octet-stream'],
      ['/index.html', 'text/html'],
    ];
    for (const [url, type] of types) {
      const res = await s.app.inject({ method: 'GET', url, headers: { host: HOST } });
      expect(res.statusCode, url).toBe(200);
      expect(String(res.headers['content-type']).startsWith(type), url).toBe(true);
    }

    const head = await s.app.inject({ method: 'HEAD', url: '/', headers: { host: HOST } });
    expect(head.statusCode).toBe(200);
    expect(head.body).toBe('');
  });

  it('missing files, folders and anything under /api/ are 404', async () => {
    const s = setup();
    for (const url of ['/missing.js', '/assets', '/assets/', '/index.html/x', '/api/index.html']) {
      const res = await s.app.inject({ method: 'GET', url, headers: { host: HOST } });
      expect([401, 404], url).toContain(res.statusCode);
      expect(res.body).not.toContain('<title>');
    }
  });

  it('nothing outside the static folder, however the path is written', async () => {
    const s = setup();
    const port = await listen(s);
    const paths = [
      '/../package.json', '/%2e%2e/package.json', '/%2E%2E/package.json', '/..%5Cpackage.json', '/%2e%2e%5cpackage.json',
      '/assets/../../package.json', '/assets/%2e%2e/%2e%2e/package.json', '/..%2fpackage.json', '/../static-evil/secret.txt',
      '/%2e%2e/static-evil/secret.txt', `/${encodeURIComponent(join(dir, 'package.json'))}`, '/C:/Windows/win.ini',
      '/c:%5cwindows%5cwin.ini', '//127.0.0.1/c$/Windows/win.ini', '/index.html::$DATA', '/index.html%00.png', '/./index.html',
    ];
    for (const path of paths) {
      const res = await rawGet(port, path);
      expect(res.status, path).toBe(404);
      expect(res.body, path).not.toContain('secret');
    }
  });

  it('staticFile() keeps every path inside the folder', () => {
    const root = staticDir;
    expect(staticFile(root, '')).toBe(join(root, 'index.html'));
    expect(staticFile(root, 'assets/a.js')).toBe(join(root, 'assets', 'a.js'));
    expect(staticFile(root, '/assets//a.js')).toBe(join(root, 'assets', 'a.js'));
    for (const bad of ['../package.json', '..', 'assets/../../x', '..\\x', 'a\\b', 'C:/x', 'C:', 'x\0y', './index.html',
      'api/tabs', 'API/me', 'index.html::$DATA']) {
      expect(staticFile(root, bad), bad).toBeNull();
    }
  });

  it('without a static folder there is only the API', async () => {
    const s = setup({ staticDir: null });
    const res = await s.app.inject({ method: 'GET', url: '/', headers: { host: HOST } });
    expect(res.statusCode).toBe(404);
  });
});

describe('WebSocket', () => {
  it('refuses a foreign Origin or Host, a missing cookie, and an escaped path without one', async () => {
    const s = setup();
    const port = await listen(s);
    const { cookie } = await pair(s);
    const cases: [string, Record<string, string>, RegExp][] = [
      ['/api/events', { host: HOST, origin: 'https://evil.example', cookie }, /403/],
      ['/api/events', { host: HOST, cookie }, /403/],
      ['/api/events', { host: 'evil.example', origin: 'http://evil.example', cookie }, /421/],
      ['/api/events', H, /401/],
      ['/%61pi/events', H, /401/],
      ['/api/tabs/t1/screen', { ...H, cookie: `${COOKIE}=nope` }, /401/],
    ];
    for (const [path, headers, status] of cases) {
      const c = wsConnect(port, path, headers);
      await expect(c.opened, `${path} ${JSON.stringify(headers)}`).rejects.toThrow(status);
    }
    expect(s.watchers).toEqual([]);
    expect(s.tabListeners.size).toBe(0);
  });

  it('an upgrade to anything else is refused or closed, and leaves no socket behind', async () => {
    for (const folder of [staticDir, null]) {
      const s = setup({ staticDir: folder });
      const port = await listen(s);
      const { cookie } = await pair(s);
      const api = wsConnect(port, '/api/tabs', { ...H, cookie });
      const code = await api.closed;
      expect(code).not.toBe(KICKED);
      expect(api.msgs).toEqual([]);
      const unknown = wsConnect(port, '/nope', { ...H, cookie });
      await unknown.closed;
      expect(unknown.msgs).toEqual([]);
      const before = s.store.list().length;
      const pairWs = wsConnect(port, '/api/pair', H);
      await pairWs.closed;
      expect(s.store.list()).toHaveLength(before);
      // afterEach's app.close() would hang on a socket left open
    }
  });

  it('a URL the router cannot decode is refused too (Fastify answers it before any hook)', async () => {
    for (const folder of [staticDir, null]) {
      const s = setup({ staticDir: folder });
      const port = await listen(s);
      const { cookie } = await pair(s);
      for (const path of ['/%E0%A4%A', '/api/tabs/%E0%A4%A/screen', '/api/tabs/%E0%A4%A/instruct']) {
        const foreign = await rawGet(port, path, { host: 'evil.example' });
        expect([421, 404], path).toContain(foreign.status);
        const plain = await rawGet(port, path, { host: HOST, cookie });
        expect([400, 404], path).toContain(plain.status);
        for (const r of [foreign, plain]) {
          expect(r.headers['x-content-type-options']).toBe('nosniff');
          expect(r.headers['x-frame-options']).toBe('DENY');
        }
        const ws = wsConnect(port, path, { host: 'evil.example' });
        await expect(ws.opened, path).rejects.toThrow(/421|404/);
        const ws2 = wsConnect(port, path, { ...H, cookie });
        await expect(ws2.opened, path).rejects.toThrow(/400|404/);
      }
      // A method nothing routes, as an upgrade: refused, and the socket closed.
      const raw = await rawSocket(port, `PROPFIND /api/events HTTP/1.1\r\nHost: ${HOST}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
      expect(raw.startsWith('HTTP/1.1 403')).toBe(true);
      // afterEach's app.close() would hang on a socket left open
    }
  });

  it('/api/events: the tabs on connect, then again after changes, at most once per 300 ms', async () => {
    const s = setup();
    const port = await listen(s);
    const { cookie } = await pair(s);
    const c = wsConnect(port, '/api/events', { ...H, cookie });
    await c.opened;
    await until(() => c.msgs.length === 1);
    expect(c.msgs[0]).toEqual({ t: 'tabs', tabs: TABS });
    s.fireTabsChanged();
    s.fireTabsChanged();
    s.fireTabsChanged();
    await sleep(150);
    expect(c.msgs).toHaveLength(1);
    await until(() => c.msgs.length === 2);
    await sleep(400);
    expect(c.msgs).toHaveLength(2);
    c.ws.send('anything'); // ignored
    s.fireTabsChanged();
    await until(() => c.msgs.length === 3);
    c.ws.close();
    await c.closed;
    await until(() => s.tabListeners.size === 0);
  });

  it('/api/events closes when the device is gone by the time something is sent', async () => {
    const s = setup();
    const port = await listen(s);
    const { cookie, id } = await pair(s);
    const c = wsConnect(port, '/api/events', { ...H, cookie });
    await c.opened;
    await until(() => c.msgs.length === 1);
    s.store.remove(id); // removed behind the server's back: no kick
    s.fireTabsChanged();
    expect(await c.closed).toBe(KICKED);
    expect(c.msgs).toHaveLength(1);
    await until(() => s.tabListeners.size === 0);
  });

  it('screen: size, data, ready, then live; client messages are ignored; kick closes it', async () => {
    const s = setup();
    const port = await listen(s);
    const { cookie, id } = await pair(s);
    const c = wsConnect(port, '/api/tabs/t1/screen', { ...H, cookie });
    await c.opened;
    await until(() => c.msgs.length === 3);
    expect(c.msgs).toEqual([{ t: 'size', cols: 80, rows: 24 }, { t: 'data', d: 'hello' }, { t: 'ready' }]);
    expect(s.watchers.map((w) => w.id)).toEqual(['t1']);

    c.ws.send(JSON.stringify({ t: 'write', sid: 't1', data: 'rm -rf /\r' }));
    c.ws.send(JSON.stringify({ t: 'resize', sid: 't1', cols: 10, rows: 5 }));
    c.ws.send('1');
    await sleep(100);
    expect(s.calls).toEqual({ instruct: [], key: [], pushTest: [] });
    expect(c.ws.readyState).toBe(WebSocket.OPEN);

    s.watchers[0]!.send({ t: 'data', d: 'live' });
    await until(() => c.msgs.length === 4);
    expect(c.msgs[3]).toEqual({ t: 'data', d: 'live' });

    s.kick(id);
    expect(await c.closed).toBe(KICKED);
    await until(() => s.watchers[0]!.stopped === 1);
  });

  it('screen: logout closes the device\'s sockets', async () => {
    const s = setup();
    const port = await listen(s);
    const { cookie } = await pair(s);
    const other = await pair(s, '다른 기기');
    const c = wsConnect(port, '/api/tabs/t1/screen', { ...H, cookie });
    const keep = wsConnect(port, '/api/events', { ...H, cookie: other.cookie });
    await c.opened;
    await keep.opened;
    const res = await s.app.inject({ method: 'POST', url: '/api/logout', headers: { ...H, cookie } });
    expect(res.statusCode).toBe(200);
    expect(await c.closed).toBe(KICKED);
    await until(() => s.watchers[0]!.stopped === 1);
    expect(keep.ws.readyState).toBe(WebSocket.OPEN);
    keep.ws.close();
  });

  it('screen: an unknown tab gets ended and the socket closes; end() closes it too', async () => {
    const s = setup();
    const port = await listen(s);
    const { cookie } = await pair(s);
    const none = wsConnect(port, '/api/tabs/none/screen', { ...H, cookie });
    expect(await none.closed).toBe(1000);
    expect(none.msgs).toEqual([{ t: 'ended' }]);

    const c = wsConnect(port, '/api/tabs/t1/screen', { ...H, cookie });
    await c.opened;
    await until(() => c.msgs.length === 3);
    s.watchers[0]!.send({ t: 'ended' });
    s.watchers[0]!.end();
    expect(await c.closed).toBe(1000);
    expect(c.msgs.at(-1)).toEqual({ t: 'ended' });
    await until(() => s.watchers[0]!.stopped === 1);
  });

  it('a socket that stops answering pings is closed; one that answers stays open', async () => {
    const s = setup({ pingMs: 40 });
    const port = await listen(s);
    const { cookie } = await pair(s);
    const live = wsConnect(port, '/api/events', { ...H, cookie });
    const gone = new WebSocket(`ws://127.0.0.1:${port}/api/tabs/t1/screen`, { headers: { ...H, cookie }, autoPong: false });
    const goneClosed = new Promise<number>((r) => { gone.on('close', (code: number) => r(code)); });
    await live.opened;
    expect(await goneClosed).toBe(1006);
    await until(() => s.watchers[0]!.stopped === 1);
    await sleep(200);
    expect(live.ws.readyState).toBe(WebSocket.OPEN);
    live.ws.close();
  });

  it('screen: a large client message closes the socket instead of being buffered', async () => {
    const s = setup();
    const port = await listen(s);
    const { cookie } = await pair(s);
    const c = wsConnect(port, '/api/tabs/t1/screen', { ...H, cookie });
    await c.opened;
    c.ws.send('x'.repeat(64 * 1024));
    expect(await c.closed).toBe(1009);
    await until(() => s.watchers[0]!.stopped === 1);
  });

  it('a device unused for 90 days is refused (401) and gone from the list; one in use is not', async () => {
    const s = setup();
    const old = await pair(s, '안 쓰는 기기');
    const used = await pair(s, '쓰는 기기');
    const DAY = 24 * 3600 * 1000;
    for (let i = 0; i < 4; i++) {
      clock += 60 * DAY;
      const ok = await s.app.inject({ method: 'GET', url: '/api/me', headers: { ...H, cookie: used.cookie } });
      expect(ok.statusCode).toBe(200);
    }
    const res = await s.app.inject({ method: 'GET', url: '/api/me', headers: { ...H, cookie: old.cookie } });
    expect(res.statusCode).toBe(401);
    expect(s.store.list().map((d) => d.id)).toEqual([used.id]);
    const again = await s.app.inject({ method: 'GET', url: '/api/me', headers: { ...H, cookie: used.cookie } });
    expect(again.statusCode).toBe(200);
  });

  it('an open socket counts as use: its device is not released while it stays connected', async () => {
    const s = setup({ pingMs: 40 });
    const port = await listen(s);
    const { cookie, id } = await pair(s);
    const c = wsConnect(port, '/api/events', { ...H, cookie });
    await c.opened;
    const start = clock;
    clock = start + IDLE_LIMIT_MS - 1000; // nearly 90 days with no request
    await until(() => s.store.list()[0]?.lastSeenAt === clock);
    clock += IDLE_LIMIT_MS - 1000; // 90 days since the first use, a few seconds since the last
    await until(() => s.store.list()[0]?.lastSeenAt === clock);
    expect(s.store.get(id)).not.toBeNull();
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
    c.ws.close();
  });
});
