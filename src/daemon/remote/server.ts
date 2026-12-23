import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import type WebSocket from 'ws';
import { readFileSync, statSync, type Stats } from 'node:fs';
import { extname, relative, resolve, sep } from 'node:path';
import { clearedCookie, hostAllowed, originAllowed, pushEndpointAllowed, pushEndpointHost, readCookie, tokenCookie } from './guards.js';
import { hashToken, newToken, type PairingCodes, type RedeemResult } from './pairing.js';
import type { RemoteDevice, RemoteStore } from './remoteStore.js';
import { REMOTE_KEYS, type RemoteKey, type RemoteTab } from './tabAccess.js';
import type { ScreenMsg, WatchScreen } from './screenStream.js';

export type { ScreenMsg } from './screenStream.js';

/**
 * The remote web's own Fastify instance (127.0.0.1:<port>, reached through
 * `tailscale serve`). It shares no routes with the desktop daemon server:
 * pairing, the tab list, a view-only screen stream, instructions, approval
 * keys and push registration are all a paired device can reach.
 *
 * Every request — WebSocket upgrades, unknown paths and static files too —
 * first passes the checks in the onRequest hook (guards.ts): an expected
 * Host, a same-origin Origin on anything that is not a plain GET/HEAD, and a
 * device cookie on everything under /api/ except pairing.
 */

export interface RemoteServerDeps {
  port: number;
  store: RemoteStore;
  codes: PairingCodes;
  listTabs(): RemoteTab[];
  /** Live view of a tab: sends ScreenMsg objects until the returned function is called. null = no such tab. */
  watchScreen: WatchScreen;
  instruct(id: string, text: string): Promise<{ ok: boolean; reason?: string }>;
  key(id: string, key: RemoteKey): { ok: boolean; reason?: string };
  onTabsChanged(cb: () => void): () => void;
  pushTest(deviceId: string): Promise<{ ok: boolean; reason?: string }>;
  /** Folder of the built remote web app, or null (then only the API). */
  staticDir: string | null;
  now(): number;
  /** How often each socket is pinged; one that has not answered the previous
   *  ping is dropped (a phone that went away without closing). Tests shorten it. */
  pingMs?: number;
}

export interface RemoteServer {
  /** Built, not listening: the caller listens and closes. */
  app: FastifyInstance;
  /** Closes every open socket of a device (it was removed). */
  kick(deviceId: string): void;
}

/** Close code of a socket whose device was removed: the client goes back to pairing. */
export const KICKED = 4001;
/** Close code of a socket that could not keep up (the client reconnects). */
const TOO_SLOW = 1013;

const BODY_LIMIT = 64 * 1024;
const TEXT_MAX = 8000;
const NAME_MAX = 40;
const ENDPOINT_MAX = 2048;
const TABS_COALESCE_MS = 300;
/** The client never needs to send anything; a bigger message closes the socket (1009). */
const WS_MAX_PAYLOAD = 4 * 1024;
/** Unsent data a socket may hold (a phone on a slow link, a backgrounded tab). */
const WS_MAX_BUFFERED = 16 * 1024 * 1024;
const PING_MS = 30_000;
/** An open socket counts as use (a phone page left open makes no requests);
 *  the file is rewritten for it at most this often. */
const SOCKET_TOUCH_WRITE_MS = 3_600_000;

const SEND_FAILED = '보내지 못했습니다';
const PUSH_BAD_FORM = '브라우저가 보낸 알림 등록 정보의 형식이 맞지 않습니다';
const pushHostRefused = (host: string): string =>
  `이 브라우저의 알림 서비스(${host})는 아직 받지 않습니다. 이 주소를 알려 주세요`;
const PAIR_REASONS: Record<Exclude<RedeemResult, 'ok'>, string> = {
  wrong: '코드가 맞지 않습니다',
  locked: '5번 틀려 이 코드는 무효입니다. PC에서 새 코드를 만드세요',
  expired: '코드가 만료되었습니다. PC에서 새 코드를 만드세요',
  none: 'PC 설정 › 원격 웹에서 기기 추가를 눌러 코드를 만드세요',
};

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

// Body schemas. A body that does not fit is refused with 400 before the
// route runs — for pairing that means a malformed code is not a guess and
// does not count toward the 5 wrong tries.
const PAIR_BODY = {
  type: 'object', additionalProperties: false, required: ['code', 'name'],
  properties: {
    code: { type: 'string', pattern: '^[0-9]{6}$' },
    name: { type: 'string', minLength: 1, maxLength: NAME_MAX },
  },
} as const;
const INSTRUCT_BODY = {
  type: 'object', additionalProperties: false, required: ['text'],
  properties: { text: { type: 'string', minLength: 1, maxLength: TEXT_MAX } },
} as const;
const KEY_BODY = {
  type: 'object', additionalProperties: false, required: ['key'],
  properties: { key: { type: 'string', enum: [...REMOTE_KEYS] } },
} as const;
const PUSH_KEY = { type: 'string', minLength: 1, maxLength: 256 } as const;
const SUBSCRIBE_BODY = {
  type: 'object', additionalProperties: false, required: ['subscription'],
  properties: {
    // Extra members are let through (PushSubscription.toJSON() has
    // expirationTime); only endpoint and keys are kept.
    subscription: {
      type: 'object', required: ['endpoint', 'keys'],
      properties: {
        endpoint: { type: 'string', minLength: 1, maxLength: ENDPOINT_MAX, pattern: '^https://' },
        keys: { type: 'object', required: ['p256dh', 'auth'], properties: { p256dh: PUSH_KEY, auth: PUSH_KEY } },
      },
    },
  },
} as const;

/** The path of `url` with %-escapes undone; null when it cannot be decoded. */
function decodedPath(url: string): string | null {
  const end = url.search(/[?#]/);
  const raw = end < 0 ? url : url.slice(0, end);
  try { return decodeURIComponent(raw); } catch { return null; }
}

type Access = 'open' | 'pair' | 'device';

/**
 * What a request needs past the Host/Origin checks. Both the route that
 * matched and the decoded path count: the router undoes %-escapes, so
 * `/%61pi/tabs` reaches the /api/tabs handler while req.url does not start
 * with /api/.
 */
function accessOf(req: FastifyRequest): Access {
  const route = req.routeOptions.url;
  const path = decodedPath(req.url);
  const routeApi = route !== undefined && route.startsWith('/api/');
  const pathApi = path === null || path === '/api' || path.startsWith('/api/');
  if (!routeApi && !pathApi) return 'open';
  if (path === '/api/pair' && (route === '/api/pair' || !routeApi)) return 'pair';
  return 'device';
}

/**
 * The file under `root` a static request names, or null. `wildcard` is the
 * router's `*` parameter (already %-decoded once; not decoded again).
 * Refused: `.`/`..` segments, backslashes, drive letters and NTFS streams
 * (any `:`), NUL, and anything under /api/. Not checked here: that it exists.
 */
export function staticFile(root: string, wildcard: string): string | null {
  if (/[\\:\0]/.test(wildcard)) return null;
  const parts = wildcard.split('/').filter((s) => s !== '');
  if (parts.some((s) => s === '.' || s === '..')) return null;
  if (parts[0]?.toLowerCase() === 'api') return null;
  if (parts.length === 0) parts.push('index.html');
  const base = resolve(root);
  const full = resolve(base, ...parts);
  return full.startsWith(base + sep) ? full : null;
}

const DEVICE_KEY = 'remoteDevice';
type WithDevice = { [DEVICE_KEY]: RemoteDevice | null };

function deviceOf(req: FastifyRequest): RemoteDevice {
  const d = (req as unknown as WithDevice)[DEVICE_KEY];
  if (!d) throw new Error('no device on an authenticated route');
  return d;
}

interface Channel {
  send(m: unknown): void;
  close(code: number, reason: string): void;
  readonly closed: boolean;
}

function securityHeaders(reply: FastifyReply, api: boolean): void {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Frame-Options', 'DENY');
  if (api) reply.header('Cache-Control', 'no-store');
}

/** An upgrade answered over HTTP leaves a raw socket that neither Node nor
 *  the websocket plugin closes; close it once the answer is out. */
function closeAfterAnswer(req: FastifyRequest, reply: FastifyReply): void {
  if (req.headers.upgrade === undefined) return;
  const socket = req.raw.socket;
  if (reply.raw.writableFinished) socket?.destroy();
  else reply.raw.once('finish', () => socket?.destroy());
}

export function buildRemoteServer(deps: RemoteServerDeps): RemoteServer {
  const app = Fastify({
    logger: false,
    bodyLimit: BODY_LIMIT,
    // Types as sent and no silently dropped members: a body that does not fit is a 400.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
    // A URL the router cannot decode is answered before any hook runs: give
    // it the same Host check and headers, and close a refused upgrade.
    frameworkErrors: (_err, rawReq, rawReply) => {
      const req = rawReq as unknown as FastifyRequest;
      const reply = rawReply as unknown as FastifyReply;
      securityHeaders(reply, true);
      closeAfterAnswer(req, reply);
      const host = req.headers.host;
      if (host === undefined || !hostAllowed(host, deps.port)) { void reply.code(421).send({ error: 'host' }); return; }
      void reply.code(400).send({ error: 'bad-request' });
    },
  });

  // JSON only (no text/plain). An empty JSON body counts as {} so a POST
  // with the JSON header and nothing to say (logout, push test) works.
  const parseJson = app.getDefaultJsonParser('error', 'error') as unknown as
    (req: FastifyRequest, body: string, done: (err: Error | null, body?: unknown) => void) => void;
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (body === '') { done(null, {}); return; }
    parseJson(req, body as string, done);
  });

  app.decorateRequest(DEVICE_KEY, null);

  app.addHook('onRequest', async (req, reply) => {
    const access = accessOf(req);
    securityHeaders(reply, access !== 'open');

    const host = req.headers.host;
    if (host === undefined || !hostAllowed(host, deps.port)) return reply.code(421).send({ error: 'host' });
    // Any Upgrade header (whatever its case or value) counts as a WebSocket.
    const upgrade = req.headers.upgrade !== undefined;
    if ((req.method !== 'GET' && req.method !== 'HEAD') || upgrade) {
      if (!originAllowed(req.headers.origin, host)) return reply.code(403).send({ error: 'origin' });
    }
    if (access === 'device') {
      const token = readCookie(req.headers.cookie);
      const dev = token ? deps.store.findByTokenHash(hashToken(token)) : null;
      if (!dev) return reply.code(401).send({ error: 'auth' });
      try { deps.store.touch(dev.id); } catch { /* the last visit is best effort */ }
      (req as unknown as WithDevice)[DEVICE_KEY] = dev;
    }
    return undefined;
  });
  // The refusals above run before the websocket plugin marks the request as
  // a WebSocket, so the plugin would not close the socket of a refused (or
  // unknown-path) upgrade. Accepted upgrades are hijacked and never get here.
  app.addHook('onResponse', async (req, reply) => { closeAfterAnswer(req, reply); });

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not found' }));
  app.setErrorHandler((err, req, reply) => {
    const e = (err ?? {}) as { statusCode?: unknown; message?: unknown };
    const code = typeof e.statusCode === 'number' ? e.statusCode : 500;
    const status = code >= 400 && code < 500 ? code : 500;
    if (status === 500) {
      console.error(`[remote] ${req.method} ${req.routeOptions.url ?? '(no route)'} failed: ${String(e.message ?? err)}`);
      return reply.code(500).send({ error: 'internal' });
    }
    const error = status === 404 ? 'not found' : status === 413 ? 'too-large' : status === 415 ? 'content-type' : 'bad-request';
    return reply.code(status).send({ error });
  });

  // Open sockets per device, so removing a device closes them at once.
  const sockets = new Map<string, Set<WebSocket>>();
  const closeSocket = (s: WebSocket, code: number, reason: string): void => {
    try { s.close(code, reason); } catch { /* already gone */ }
  };
  const kick = (deviceId: string): void => {
    const set = sockets.get(deviceId);
    if (!set) return;
    sockets.delete(deviceId);
    for (const s of set) closeSocket(s, KICKED, 'device removed');
  };

  /** Every message to a socket goes through here: only while open, only
   *  while its device still exists, and not past the buffer limit. */
  const openChannel = (socket: WebSocket, deviceId: string): Channel => {
    let set = sockets.get(deviceId);
    if (!set) { set = new Set(); sockets.set(deviceId, set); }
    set.add(socket);
    let closed = false;
    // Browsers answer pings by themselves. No answer by the next ping: the
    // phone is gone without closing (a dropped link behind tailscale serve).
    let answered = true;
    socket.on('pong', () => {
      answered = true;
      try { deps.store.touch(deviceId, SOCKET_TOUCH_WRITE_MS); } catch { /* the last visit is best effort */ }
    });
    const pinger = setInterval(() => {
      if (!answered) { socket.terminate(); return; }
      answered = false;
      try { socket.ping(); } catch { /* closing */ }
    }, deps.pingMs ?? PING_MS);
    pinger.unref();
    socket.on('close', () => {
      closed = true;
      clearInterval(pinger);
      const cur = sockets.get(deviceId);
      cur?.delete(socket);
      if (cur && cur.size === 0) sockets.delete(deviceId);
    });
    const ch: Channel = {
      get closed() { return closed || socket.readyState !== socket.OPEN; },
      close(code, reason) {
        if (closed) return;
        closed = true;
        closeSocket(socket, code, reason);
      },
      send(m) {
        if (ch.closed) return;
        let alive: boolean;
        try { alive = deps.store.get(deviceId) !== null; } catch { alive = false; }
        if (!alive) { ch.close(KICKED, 'device removed'); return; }
        if (socket.bufferedAmount > WS_MAX_BUFFERED) { ch.close(TOO_SLOW, 'too slow'); return; }
        try { socket.send(JSON.stringify(m)); } catch { /* receiver gone */ }
      },
    };
    return ch;
  };

  void app.register(fastifyWebsocket, { options: { maxPayload: WS_MAX_PAYLOAD } });
  void app.register(async (f) => {
    f.post<{ Body: { code: string; name: string } }>('/api/pair', { schema: { body: PAIR_BODY } }, async (req, reply) => {
      const r = deps.codes.redeem(req.body.code);
      if (r !== 'ok') return reply.code(400).send({ ok: false, reason: PAIR_REASONS[r] });
      const token = newToken();
      const dev = deps.store.addDevice(req.body.name, hashToken(token));
      reply.header('Set-Cookie', tokenCookie(token));
      return { ok: true, name: dev.name };
    });

    f.get('/api/me', async (req) => {
      const d = deviceOf(req);
      return { id: d.id, name: d.name, push: d.push !== null };
    });

    f.post('/api/logout', async (req, reply) => {
      const d = deviceOf(req);
      deps.store.remove(d.id);
      kick(d.id);
      reply.header('Set-Cookie', clearedCookie());
      return { ok: true };
    });

    f.get('/api/tabs', async () => ({ tabs: deps.listTabs() }));

    f.get('/api/events', { websocket: true, exposeHeadRoute: false }, (socket, req) => {
      const ch = openChannel(socket, deviceOf(req).id);
      let timer: NodeJS.Timeout | null = null;
      let off: (() => void) | null = null;
      socket.on('close', () => {
        off?.();
        off = null;
        if (timer) clearTimeout(timer);
        timer = null;
      });
      const sendTabs = (): void => {
        let tabs: RemoteTab[];
        try { tabs = deps.listTabs(); } catch (err) {
          console.error(`[remote] tab list failed: ${(err as Error).message}`);
          return;
        }
        ch.send({ t: 'tabs', tabs });
      };
      sendTabs();
      // Changes come in bursts (one tab's work state, then the list): send
      // the whole list again at most once per TABS_COALESCE_MS.
      let lastSent = deps.now();
      off = deps.onTabsChanged(() => {
        if (timer || ch.closed) return;
        const wait = Math.min(TABS_COALESCE_MS, Math.max(0, lastSent + TABS_COALESCE_MS - deps.now()));
        timer = setTimeout(() => {
          timer = null;
          lastSent = deps.now();
          sendTabs();
        }, wait);
      });
      // Messages from the client are ignored.
    });

    f.get<{ Params: { id: string } }>('/api/tabs/:id/screen', { websocket: true, exposeHeadRoute: false }, (socket, req) => {
      const ch = openChannel(socket, deviceOf(req).id);
      let stop: (() => void) | null = null;
      socket.on('close', () => {
        const s = stop;
        stop = null;
        s?.();
      });
      let s: (() => void) | null;
      try {
        s = deps.watchScreen(req.params.id, (m) => ch.send(m), () => ch.close(1000, 'ended'));
      } catch (err) {
        console.error(`[remote] screen view failed: ${(err as Error).message}`);
        s = null;
      }
      if (!s) {
        ch.send({ t: 'ended' } satisfies ScreenMsg);
        ch.close(1000, 'ended');
        return;
      }
      stop = s;
      // Messages from the client are ignored: no input, no resize.
    });

    f.post<{ Params: { id: string }; Body: { text: string } }>('/api/tabs/:id/instruct', { schema: { body: INSTRUCT_BODY } }, async (req, reply) => {
      let r: { ok: boolean; reason?: string };
      try { r = await deps.instruct(req.params.id, req.body.text); } catch (err) {
        console.error(`[remote] instruction to a tab failed: ${(err as Error).message}`);
        return reply.code(500).send({ ok: false, reason: SEND_FAILED });
      }
      if (r.ok) return { ok: true };
      return reply.code(409).send({ ok: false, reason: r.reason ?? SEND_FAILED });
    });

    f.post<{ Params: { id: string }; Body: { key: RemoteKey } }>('/api/tabs/:id/key', { schema: { body: KEY_BODY } }, async (req, reply) => {
      let r: { ok: boolean; reason?: string };
      try { r = deps.key(req.params.id, req.body.key); } catch (err) {
        console.error(`[remote] key to a tab failed: ${(err as Error).message}`);
        return reply.code(500).send({ ok: false, reason: SEND_FAILED });
      }
      if (r.ok) return { ok: true };
      return reply.code(409).send({ ok: false, reason: r.reason ?? SEND_FAILED });
    });

    f.get('/api/push/key', async () => ({ publicKey: deps.store.vapid().publicKey }));

    f.post<{ Body: { subscription: { endpoint: string; keys: { p256dh: string; auth: string } } } }>(
      '/api/push/subscribe', { schema: { body: SUBSCRIBE_BODY }, attachValidation: true }, async (req, reply) => {
        // Each refusal says which it is, so the phone shows more than "bad request".
        if (req.validationError) return reply.code(400).send({ ok: false, reason: PUSH_BAD_FORM });
        const { endpoint, keys } = req.body.subscription;
        if (!pushEndpointAllowed(endpoint)) {
          const host = pushEndpointHost(endpoint);
          return reply.code(400).send({ ok: false, reason: host ? pushHostRefused(host) : PUSH_BAD_FORM });
        }
        deps.store.setPush(deviceOf(req).id, { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } });
        return { ok: true };
      });

    f.post('/api/push/test', async (req, reply) => {
      const id = deviceOf(req).id;
      let r: { ok: boolean; reason?: string };
      try { r = await deps.pushTest(id); } catch (err) {
        console.error(`[remote] test notification failed: ${(err as Error).message}`);
        return reply.code(500).send({ ok: false, reason: SEND_FAILED });
      }
      return r.ok ? { ok: true } : { ok: false, reason: r.reason ?? SEND_FAILED };
    });

    // The built web app: read with readFileSync so it also works from
    // Electron's app.asar (which @fastify/static cannot). No cookie needed;
    // the files hold no data.
    const staticDir = deps.staticDir;
    if (staticDir !== null) {
      const root = resolve(staticDir);
      f.get('/*', async (req, reply) => {
        const file = staticFile(root, (req.params as { '*'?: string })['*'] ?? '');
        let st: Stats | undefined;
        try { st = file ? statSync(file, { throwIfNoEntry: false }) : undefined; } catch { st = undefined; }
        if (!file || !st?.isFile()) return reply.code(404).send({ error: 'not found' });
        let body: Buffer;
        try { body = readFileSync(file); } catch { return reply.code(404).send({ error: 'not found' }); }
        const rel = relative(root, file).split(sep).join('/');
        if (rel === 'sw.js') reply.header('Service-Worker-Allowed', '/');
        reply.header('Cache-Control', rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
        return reply.type(TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream').send(body);
      });
    }
  });

  return { app, kick };
}
