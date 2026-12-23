import { ipcMain, protocol, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import type { DaemonHandle } from '../../daemon/app';
import type { ClientConnection } from '../../daemon/ws/gateway';
import { WEB_DIST } from '../../daemon/http/server';
import { APP_ORIGIN, APP_SCHEME, isAppSender } from './appOrigin';

/**
 * Renderer ⇄ in-process daemon, without a network port.
 *
 * - The web client is served from `app://ai-explorer/` (files read straight
 *   from WEB_DIST), so no HTTP listener is needed to show the UI.
 * - API calls arrive as `daemon:request` and run through `server.inject` —
 *   the exact same Fastify routes, minus the socket.
 * - The terminal stream uses `daemon:stream-*` channels backed by
 *   ws/gateway.ts.
 *
 * Only the main window's top frame, while it shows the app, may use any of
 * this (see appOrigin.ts).
 */

export { APP_ORIGIN, APP_SCHEME };

/** Must run before `app.whenReady()` resolves. `standard` gives the scheme
 *  normal URL resolution (so `/assets/x.js` works), `secure` makes it a
 *  secure context (clipboard API, etc.). */
export function registerAppSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

/** What the page may load. Enforced since 3.5.75 (report-only from 3.5.73: the
 *  VM run saw no violation on any screen); a violation is blocked and still
 *  shows in daemon.log as a [page] error.
 *  'unsafe-inline' is for styles only (xterm and Svelte set them inline). */
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
  "font-src 'self' data:", "connect-src 'self'", "worker-src 'self' blob:", "object-src 'none'", "frame-src 'none'",
  "base-uri 'none'", "form-action 'none'",
].join('; ');

/** Serve the built web client for `app://ai-explorer/...`. Unknown paths fall
 *  back to index.html (SPA). Paths are confined to WEB_DIST.
 *  Files are read with Node's fs, which Electron patches to read inside
 *  app.asar — in the installed app WEB_DIST lives in the archive. */
export function serveWebClient(): void {
  const root = normalize(WEB_DIST);
  const index = join(root, 'index.html');
  protocol.handle(APP_SCHEME, (req) => {
    let rel: string;
    try { rel = decodeURIComponent(new URL(req.url).pathname); }
    catch { return new Response('bad request', { status: 400 }); }
    const candidate = normalize(join(root, rel === '/' ? 'index.html' : rel));
    if (candidate !== root && !candidate.startsWith(root + sep)) {
      return new Response('forbidden', { status: 403 });
    }
    const file = existsSync(candidate) && statSync(candidate).isFile() ? candidate : index;
    try {
      const body = readFileSync(file);
      const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
      return new Response(body, {
        status: 200,
        headers: { 'content-type': type, ...(type.startsWith('text/html') ? { 'content-security-policy': CSP } : {}) },
      });
    } catch {
      return new Response('not found', { status: 404 });
    }
  });
}

const METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']);

interface DaemonRequest { method: string; url: string; body?: string }

export interface DaemonBridge { dispose(): void }

export function wireDaemonBridge(
  daemon: DaemonHandle,
  getWindow: () => BrowserWindow | null,
): DaemonBridge {
  const fromApp = (e: IpcMainEvent | IpcMainInvokeEvent): boolean => isAppSender(e, getWindow());

  ipcMain.handle('daemon:request', async (e, req: DaemonRequest) => {
    if (!fromApp(e)) throw new Error('forbidden');
    if (!req || typeof req.url !== 'string' || !req.url.startsWith('/api/')
        || typeof req.method !== 'string' || !METHODS.has(req.method)) {
      throw new Error('bad daemon request');
    }
    const res = await daemon.server.inject({
      method: req.method as 'GET',
      url: req.url,
      ...(typeof req.body === 'string'
        ? { payload: req.body, headers: { 'content-type': 'application/json' } }
        : {}),
    });
    return { status: res.statusCode, body: res.body };
  });

  // One stream per webContents. A renderer reload re-opens it; the previous
  // connection (and its PTY subscriptions) is disposed first.
  const conns = new Map<number, ClientConnection>();
  const watched = new Set<number>();
  const closeConn = (id: number): void => {
    conns.get(id)?.dispose();
    conns.delete(id);
  };

  ipcMain.on('daemon:stream-open', (e) => {
    const wc = e.sender;
    if (!fromApp(e)) return;
    closeConn(wc.id);
    const conn = daemon.openClient({
      send: (raw) => { if (!wc.isDestroyed()) wc.send('daemon:stream-msg', raw); },
    });
    conns.set(wc.id, conn);
    if (!watched.has(wc.id)) {
      watched.add(wc.id);
      const id = wc.id;
      wc.on('destroyed', () => { closeConn(id); watched.delete(id); });
      wc.on('render-process-gone', () => closeConn(id));
      // A committed top-level load only. did-start-navigation also fires for a
      // navigation the window guard then blocks (mainWindow.ts), which would
      // drop the terminal stream of a page that stays open.
      wc.on('did-navigate', () => closeConn(id));
    }
  });
  ipcMain.on('daemon:stream-send', (e, raw: unknown) => {
    if (typeof raw !== 'string' || !fromApp(e)) return;
    conns.get(e.sender.id)?.handleMessage(raw);
  });
  ipcMain.on('daemon:stream-close', (e) => { if (fromApp(e)) closeConn(e.sender.id); });

  return {
    dispose(): void {
      ipcMain.removeHandler('daemon:request');
      ipcMain.removeAllListeners('daemon:stream-open');
      ipcMain.removeAllListeners('daemon:stream-send');
      ipcMain.removeAllListeners('daemon:stream-close');
      for (const id of [...conns.keys()]) closeConn(id);
    },
  };
}
