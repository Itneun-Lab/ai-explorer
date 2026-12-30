/**
 * The remote web changes nothing on the desktop side (design 4–6, 8a).
 *
 * A real SessionManager (temp MetadataStore, fake PTY) and a real
 * ScheduleService under a RemoteWeb that listens on a free 127.0.0.1 port;
 * a phone is a `ws` client / http request with the right Host, Origin and
 * the cookie a pairing gave it. Real timers: the daemon's own clock is the
 * real one plus a skew, so the CLI can look "ready" without waiting.
 *
 * Nothing is stubbed on the instruct path: POST /instruct goes through
 * RemoteWeb.instruct, ScheduleService.deliverOutside (its real nextStep
 * checks) and SessionManager.deliverPrompt, with a claude tab that the fake
 * PTY made look resting (title, bracketed paste, quiet output).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { connect, createServer, type AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import WebSocket from 'ws';
import { Config, type ConfigData } from '../config/Config.js';
import { MetadataStore } from '../store/MetadataStore.js';
import { ScheduleStore } from '../schedule/ScheduleStore.js';
import { ScheduleService } from '../schedule/ScheduleService.js';
import { PtyManager, type FakePty } from '../session/PtyManager.js';
import { SessionManager } from '../session/SessionManager.js';
import { GroupView } from '../http/routes/groups.js';
import { RemoteWeb } from './RemoteWeb.js';
import { COOKIE } from './guards.js';
import type { ScreenMsg } from './screenStream.js';

const E = '\x1b';
const title = (s: string): string => `${E}]0;${s}\x07`;
const CLAUDE_UP = title('C:\\Windows\\System32\\cmd.exe - claude') + `${E}[?2004h` + title('✳ 작업');

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await sleep(10);
  }
}

interface Tab { id: string; pty: FakePty; feed: (d: string) => Promise<void>; writes: () => string[] }

let root: string;
let configPath: string;
let config: ConfigData;
let skew: number;
let meta: MetadataStore;
let sm: SessionManager;
let schedules: ScheduleService;
let groupView: GroupView;
let web: RemoteWeb;
let port: number;
const ptys: FakePty[] = [];
const sockets: WebSocket[] = [];

const clock = (): number => Date.now() + skew;
const storeFile = (): string => join(root, 'remote-web.json');

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const p = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

function canConnect(p: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect(p, '127.0.0.1');
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'aie-remote-noimpact-'));
  configPath = join(root, 'config.json');
  config = Config.bootstrap(configPath);
  skew = 0;
  meta = MetadataStore.open(join(root, 'session.db'));
  let n = 0;
  sm = new SessionManager({
    store: meta,
    makePtyManager: (hooks) => new PtyManager(() => {
      const pty: FakePty = { pid: 100 + ptys.length, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() };
      ptys.push(pty);
      return pty;
    }, hooks),
    eventRoot: join(root, 'sessions'),
    now: clock,
    idGen: () => `s${++n}`,
  });
  schedules = new ScheduleService({
    store: new ScheduleStore(meta.handle),
    sessions: meta,
    sm,
    records: { claude: () => 'present', codex: () => 'present' },
    prepareStart: async () => null,
    win32Input: false,
    now: clock,
    idGen: () => `sch-${++n}`,
  });
  groupView = new GroupView();
  web = new RemoteWeb({
    root, config, configPath, sm, schedules,
    groups: () => meta.listGroups(),
    isVisible: (id) => groupView.isVisible(id),
    win32Input: false,
    now: clock,
    staticDir: null,
    closeCapMs: 300,
  });
  port = await freePort();
  Object.assign(config, Config.update(configPath, { remoteWeb: { enabled: false, port } }));
  const st = await web.setEnabled(true);
  expect(st.listening).toBe(true);
});

afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  await web.shutdown();
  schedules.stop();
  meta.close();
  ptys.length = 0;
  await rm(root, { recursive: true, force: true });
});

/** A claude tab whose CLI looks up and resting (feeds go through the PTY's onData). */
async function openTab(label: string): Promise<Tab> {
  const id = sm.create({ tool: 'claude', cwd: join(root, label), cols: 80, rows: 24, paneId: 'p1', tabLabel: label });
  const pty = ptys[ptys.length - 1]!;
  const feed = async (d: string): Promise<void> => {
    (pty.onData as unknown as { mock: { calls: [(x: string) => void][] } }).mock.calls[0]![0](d);
    await sleep(40); // PtyManager batches output
  };
  await feed(CLAUDE_UP);
  return { id, pty, feed, writes: () => (pty.write as unknown as { mock: { calls: [string][] } }).mock.calls.map((c) => c[0]) };
}

/** The CLI has been up and quiet long enough to take a prompt. */
function settleClock(): void { skew += 10_000; }

// ---- phone side -------------------------------------------------------

interface Res { status: number; body: string; headers: Record<string, unknown> }
function http(method: 'GET' | 'POST', path: string, body?: unknown, cookie?: string): Promise<Res> {
  const text = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const r = httpRequest({
      host: '127.0.0.1', port, path, method,
      headers: {
        host: `127.0.0.1:${port}`,
        ...(method === 'POST' ? { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(text ?? '') } : {}),
        ...(cookie ? { cookie } : {}),
      },
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b, headers: res.headers }));
    });
    r.on('error', reject);
    r.end(text);
  });
}

async function pair(): Promise<string> {
  const code = web.newCode().code!.code;
  const res = await http('POST', '/api/pair', { code, name: '휴대폰' });
  expect(res.status).toBe(200);
  const cookie = String((res.headers['set-cookie'] as string[])[0]).split(';')[0]!;
  expect(cookie.startsWith(`${COOKIE}=`)).toBe(true);
  return cookie;
}

interface Watch { msgs: ScreenMsg[]; ws: WebSocket; closed: Promise<number>; open: () => boolean }
async function watch(cookie: string, id: string): Promise<Watch> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/tabs/${id}/screen`, {
    headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, cookie },
  });
  sockets.push(ws);
  const msgs: ScreenMsg[] = [];
  ws.on('message', (d) => { msgs.push(JSON.parse(String(d)) as ScreenMsg); });
  const closed = new Promise<number>((r) => ws.on('close', (code: number) => r(code)));
  await new Promise<void>((r, j) => { ws.on('open', () => r()); ws.on('error', j); });
  return { msgs, ws, closed, open: () => ws.readyState === WebSocket.OPEN };
}

const kinds = (id: string): string[] => [...sm.readEvents(id, 1)].map((e) => e.kind);
const resizeCalls = (t: Tab): number => (t.pty.resize as unknown as { mock: { calls: unknown[] } }).mock.calls.length;

// ---- tests -------------------------------------------------------------

describe('the remote web leaves the desktop alone', () => {
  it('pairing, the tab list, a screen view and an instruction never resize a tab or change the tab set', async () => {
    const a = await openTab('A');
    const b = await openTab('B');
    settleClock();
    groupView.setVisible([a.id]);
    const before = sm.list().map((r) => ({ id: r.id, status: r.status, tabOrder: r.tabOrder, groupId: r.groupId, groupSlot: r.groupSlot }));
    const eventsBefore = { a: kinds(a.id), b: kinds(b.id) };
    expect(resizeCalls(a)).toBe(0);
    expect(resizeCalls(b)).toBe(0);

    const cookie = await pair();
    const tabs = await http('GET', '/api/tabs', undefined, cookie);
    expect(tabs.status).toBe(200);
    expect((JSON.parse(tabs.body) as { tabs: { id: string }[] }).tabs.map((t) => t.id).sort()).toEqual([a.id, b.id].sort());

    const w = await watch(cookie, a.id);
    await until(() => w.msgs.some((m) => m.t === 'ready'));
    expect(w.msgs.map((m) => m.t)).toContain('size');
    // What the phone sends is ignored: no input, no resize.
    w.ws.send(JSON.stringify({ t: 'resize', cols: 10, rows: 5 }));
    w.ws.send(JSON.stringify({ t: 'input', d: 'zzz' }));
    await sleep(100);

    const ins = await http('POST', `/api/tabs/${a.id}/instruct`, { text: '시험해줘' }, cookie);
    expect(ins.status).toBe(200);

    expect(resizeCalls(a)).toBe(0);
    expect(resizeCalls(b)).toBe(0);
    expect(kinds(a.id)).not.toContain('resize');
    expect(kinds(b.id)).toEqual(eventsBefore.b);
    expect(a.writes()).not.toContain('zzz');
    const after = sm.list().map((r) => ({ id: r.id, status: r.status, tabOrder: r.tabOrder, groupId: r.groupId, groupSlot: r.groupSlot }));
    expect(after).toEqual(before);
    expect(groupView.isVisible(a.id)).toBe(true);
    expect(groupView.isVisible(b.id)).toBe(false);
  });

  it('a remote instruction writes to that tab only and renews only its typed time', async () => {
    const a = await openTab('A');
    const b = await openTab('B');
    settleClock();
    // The PC user typed into B earlier: its typed time and keys are on record.
    sm.write(b.id, 'x');
    const bTyped = sm.lastTypedAt(b.id);
    const bKeyed = sm.lastKeyedAt(b.id);
    expect(bTyped).not.toBeNull();
    expect(sm.lastTypedAt(a.id)).toBeNull();
    const aBefore = a.writes().length;
    const bBefore = b.writes().length;
    skew += 5000;

    const cookie = await pair();
    const t0 = clock();
    const res = await http('POST', `/api/tabs/${a.id}/instruct`, { text: '지시 문장' }, cookie);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true });

    const sent = a.writes().slice(aBefore);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain('지시 문장');
    expect(sent[1]).toBe('\r');
    expect(b.writes().length).toBe(bBefore);

    const aTyped = sm.lastTypedAt(a.id);
    expect(aTyped).not.toBeNull();
    expect(aTyped!).toBeGreaterThanOrEqual(t0);
    expect(sm.lastTypedAt(b.id)).toBe(bTyped);
    expect(sm.lastKeyedAt(b.id)).toBe(bKeyed);
    // The remote input is not "the PC user's last key" on A either.
    expect(sm.lastKeyedAt(a.id)).toBeNull();
  });

  it('an approval key writes exactly that key to that tab; a second key right after is allowed', async () => {
    const a = await openTab('A');
    const b = await openTab('B');
    settleClock();
    const aBefore = a.writes().length;
    const bBefore = b.writes().length;
    const cookie = await pair();

    const first = await http('POST', `/api/tabs/${a.id}/key`, { key: '1' }, cookie);
    expect(first.status).toBe(200);
    expect(a.writes().slice(aBefore)).toEqual(['1']);
    expect(b.writes().length).toBe(bBefore);

    const second = await http('POST', `/api/tabs/${a.id}/key`, { key: '1' }, cookie);
    expect(second.status).toBe(200);
    expect(a.writes().slice(aBefore)).toEqual(['1', '1']);
    expect(b.writes().length).toBe(bBefore);
  });

  it('the screen socket never carries what the PC user typed, only output', async () => {
    const a = await openTab('A');
    const cookie = await pair();
    const w = await watch(cookie, a.id);
    await until(() => w.msgs.some((m) => m.t === 'ready'));

    sm.write(a.id, 'SECRET-PC-TYPED');
    await a.feed('OUT-MARKER-1');
    await until(() => JSON.stringify(w.msgs).includes('OUT-MARKER-1'));
    expect(JSON.stringify(w.msgs)).not.toContain('SECRET-PC-TYPED');

    // A late view replays the past: still no input.
    const late = await watch(cookie, a.id);
    await until(() => late.msgs.some((m) => m.t === 'ready'));
    expect(JSON.stringify(late.msgs)).toContain('OUT-MARKER-1');
    expect(JSON.stringify(late.msgs)).not.toContain('SECRET-PC-TYPED');
  });

  it('closing a watched tab’s session ends the socket; reconnecting gives its last screen and stays open', async () => {
    const a = await openTab('A');
    await a.feed('LAST-SCREEN-TEXT');
    const cookie = await pair();
    const w = await watch(cookie, a.id);
    await until(() => w.msgs.some((m) => m.t === 'ready'));

    sm.suspend(a.id);
    expect(sm.get(a.id)).toMatchObject({ status: 'orphaned' });
    expect(sm.get(a.id)!.standbyAt).not.toBeNull();
    await until(() => w.msgs.some((m) => m.t === 'ended'));
    await w.closed;
    expect(w.msgs[w.msgs.length - 1]).toEqual({ t: 'ended' });

    const again = await watch(cookie, a.id);
    await until(() => again.msgs.some((m) => m.t === 'ready'));
    const types = again.msgs.map((m) => m.t);
    expect(types).toContain('size');
    expect(types).toContain('data');
    expect(types[types.length - 1]).toBe('ready');
    expect(JSON.stringify(again.msgs)).toContain('LAST-SCREEN-TEXT');
    expect(types).not.toContain('ended');
    await sleep(200);
    expect(again.open()).toBe(true);
  });

  it('the desktop’s tab info (cwd, start command, conversation id and title, log folder) is not served to a paired phone', async () => {
    const a = await openTab('A');
    const cookie = await pair();
    // JSON writes a Windows path's backslashes doubled, so a whole path would
    // never match its body: look for the temp folder's own name, which both
    // the tab's folder and its log folder sit under (and a tab named 'A' never shows).
    const folder = basename(root);
    expect(sm.get(a.id)!.cwd).toContain(folder);
    expect(sm.logDirOf(a.id)!).toContain(folder);
    // The desktop daemon serves /api/sessions/:id/info; the phone's server
    // must have no such path, even with a valid cookie.
    for (const path of [`/api/sessions/${a.id}/info`, `/api/tabs/${a.id}/info`, `/api/tabs/${a.id}`, `/%61pi/sessions/${a.id}/info`, `/api/sessions/${a.id}`]) {
      const res = await http('GET', path, undefined, cookie);
      expect(res.status, path).toBe(404);
      expect(res.body, path).not.toContain(folder);
    }
    // What the phone does get of a tab holds none of it.
    const tabs = await http('GET', '/api/tabs', undefined, cookie);
    expect(tabs.status).toBe(200);
    for (const secret of [folder, 'conversation', 'logDir', 'cliSessionId', 'command', 'cwd']) {
      expect(tabs.body, secret).not.toContain(secret);
    }
  });

  it('the phone’s server is built from its own routes: nothing under remote/ pulls in the desktop daemon’s route files', async () => {
    const here = new URL('.', import.meta.url);
    const files = (await readdir(here)).filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts'));
    expect(files).toContain('server.ts');
    for (const name of files) {
      const src = await readFile(new URL(name, here), 'utf8');
      expect(src, name).not.toMatch(/from\s+['"][^'"]*http\/(routes|server)[^'"]*['"]/);
      expect(src, name).not.toContain('registerSessionRoutes');
      expect(src, name).not.toContain('buildServer');
    }
  });

  it('turning it off closes the port and the open sockets, and does not touch remote-web.json', async () => {
    const a = await openTab('A');
    const cookie = await pair();
    const w = await watch(cookie, a.id);
    await until(() => w.msgs.some((m) => m.t === 'ready'));
    expect(await canConnect(port)).toBe(true);
    await sleep(100);
    const fileBefore = await readFile(storeFile());
    const mtimeBefore = (await stat(storeFile())).mtimeMs;

    const st = await web.setEnabled(false);
    expect(st.listening).toBe(false);
    expect(st.enabled).toBe(false);
    await w.closed;
    expect(w.open()).toBe(false);
    expect(await canConnect(port)).toBe(false);

    expect((await readFile(storeFile())).equals(fileBefore)).toBe(true);
    expect((await stat(storeFile())).mtimeMs).toBe(mtimeBefore);
    // The tab itself is as it was.
    expect(sm.get(a.id)).toMatchObject({ status: 'running' });
    expect(Config.load(configPath).remoteWeb).toEqual({ enabled: false, port });
  });
});
