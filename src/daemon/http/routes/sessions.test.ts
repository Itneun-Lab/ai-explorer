import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../../store/MetadataStore.js';
import { EventLog } from '../../store/EventLog.js';
import { PtyManager, type FakePty } from '../../session/PtyManager.js';
import { SessionManager, type ConversationDeps } from '../../session/SessionManager.js';
import { RestorePlanner } from '../../lifecycle/RestorePlanner.js';
import { buildServer } from '../server.js';
import type { ConfigData } from '../../config/Config.js';

// Whether this PC has the CLIs must not matter here.
vi.mock('../../util/toolAvailability.js', async (original) => ({
  ...await original<typeof import('../../util/toolAvailability.js')>(),
  detect: async () => ({ claude: true, codex: true, agy: true, opencode: true }),
}));

function fakePty(): FakePty {
  return { pid: 1, onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} };
}

let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-routes-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function setup(extraConfig: Partial<ConfigData> = {}) {
  const store = MetadataStore.open(join(root, 'session.db'));
  let nextId = 0;
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager(() => fakePty(), hooks),
    eventRoot: join(root, 'sessions'),
    now: () => 1000,
    idGen: () => `s-${++nextId}`,
  });
  const planner = new RestorePlanner({ store, eventRoot: join(root, 'sessions') });
  const server = buildServer({
    config: { token: 't', bind: '127.0.0.1', port: 0, dataPath: root, ...extraConfig },
    configPath: join(root, 'config.json'),
    sm, planner, store,
  });
  const auth = { authorization: 'Bearer t' };
  return { server, sm, store, auth, close: async () => { await server.close(); store.close(); } };
}

describe('sessions routes', () => {
  it('POST /api/sessions creates and returns the id', async () => {
    const { server, auth, close } = setup();
    try {
      const res = await server.inject({
        method: 'POST', url: '/api/sessions', headers: auth,
        payload: { tool: 'claude', cwd: join(root, 'x'), cols: 80, rows: 24 },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ id: 's-1' });
    } finally { await close(); }
  });

  it('GET /api/sessions lists running sessions', async () => {
    const { server, sm, auth, close } = setup();
    try {
      sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      sm.create({ tool: 'codex',  cwd: '.', cols: 80, rows: 24 });
      const res = await server.inject({ method: 'GET', url: '/api/sessions', headers: auth });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.sessions).toHaveLength(2);
      expect(body.sessions[0].tool).toBeDefined();
    } finally { await close(); }
  });

  it('GET /api/sessions/:id returns the row, 404 if missing', async () => {
    const { server, sm, auth, close } = setup();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const hit = await server.inject({ method: 'GET', url: `/api/sessions/${id}`, headers: auth });
      expect(hit.statusCode).toBe(200);
      expect(hit.json().tool).toBe('claude');

      const miss = await server.inject({ method: 'GET', url: '/api/sessions/missing', headers: auth });
      expect(miss.statusCode).toBe(404);
    } finally { await close(); }
  });

  it('DELETE /api/sessions/:id terminates the session', async () => {
    const { server, sm, auth, close } = setup();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const res = await server.inject({ method: 'DELETE', url: `/api/sessions/${id}`, headers: auth });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
      expect(sm.get(id)?.status).toBe('exited');
    } finally { await close(); }
  });

  it('refuses non-loopback callers with 403 (no remote access)', async () => {
    const { server, close } = setup();
    try {
      const res = await server.inject({ method: 'GET', url: '/api/sessions', remoteAddress: '10.0.0.5' });
      expect(res.statusCode).toBe(403);
    } finally { await close(); }
  });
});

describe('sessions rename + move-pane', () => {
  it('POST /api/sessions/:id/rename updates the label', async () => {
    const { server, sm, store, auth, close } = setup();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24, tabLabel: 'old' });
      const res = await server.inject({
        method: 'POST', url: `/api/sessions/${id}/rename`, headers: auth,
        payload: { label: 'new' },
      });
      expect(res.statusCode).toBe(200);
      expect(store.getSession(id)?.tabLabel).toBe('new');
    } finally { await close(); }
  });

  it('POST /api/sessions/:id/move-pane updates pane_id', async () => {
    const { server, sm, store, auth, close } = setup();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24, paneId: 'pane-left' });
      const res = await server.inject({
        method: 'POST', url: `/api/sessions/${id}/move-pane`, headers: auth,
        payload: { paneId: 'pane-right' },
      });
      expect(res.statusCode).toBe(200);
      expect(store.getSession(id)?.paneId).toBe('pane-right');
    } finally { await close(); }
  });

  it('POST /api/sessions/:id/note sets, keeps line breaks, and clears a blank note', async () => {
    const { server, sm, store, auth, close } = setup();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      expect(store.getSession(id)?.tabNote).toBeNull();
      const set = await server.inject({
        method: 'POST', url: `/api/sessions/${id}/note`, headers: auth,
        payload: { note: '시험은 docs/test.md 기준\n둘째 줄' },
      });
      expect(set.statusCode).toBe(200);
      expect(store.getSession(id)?.tabNote).toBe('시험은 docs/test.md 기준\n둘째 줄');
      const clear = await server.inject({
        method: 'POST', url: `/api/sessions/${id}/note`, headers: auth, payload: { note: '  \n ' },
      });
      expect(clear.statusCode).toBe(200);
      expect(store.getSession(id)?.tabNote).toBeNull();
      const long = await server.inject({
        method: 'POST', url: `/api/sessions/${id}/note`, headers: auth, payload: { note: 'x'.repeat(2001) },
      });
      expect(long.statusCode).toBe(400);
    } finally { await close(); }
  });
});

describe('sessions suspend', () => {
  it('marks the tab as closed on purpose, except when the caller opens it again itself (CLI update)', async () => {
    const { server, sm, auth, close } = setup();
    try {
      const a = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const b = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      await server.inject({ method: 'POST', url: `/api/sessions/${a}/suspend`, headers: auth });
      await server.inject({ method: 'POST', url: `/api/sessions/${b}/suspend`, headers: auth, payload: { reopening: true } });
      expect(sm.get(a)).toMatchObject({ status: 'orphaned', standbyAt: expect.any(Number) });
      expect(sm.get(b)).toMatchObject({ status: 'orphaned', standbyAt: null });
    } finally { await close(); }
  });

  it('POST /api/sessions/:id/suspend orphans a running session', async () => {
    const { server, sm, store, auth, close } = setup();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const res = await server.inject({ method: 'POST', url: `/api/sessions/${id}/suspend`, headers: auth });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
      expect(store.getSession(id)?.status).toBe('orphaned');
    } finally { await close(); }
  });

  it('returns 404 for an unknown session', async () => {
    const { server, auth, close } = setup();
    try {
      const res = await server.inject({ method: 'POST', url: '/api/sessions/missing/suspend', headers: auth });
      expect(res.statusCode).toBe(404);
    } finally { await close(); }
  });

  it('returns 409 when the session is not running', async () => {
    const { server, sm, auth, close } = setup();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      sm.suspend(id); // now orphaned
      const res = await server.inject({ method: 'POST', url: `/api/sessions/${id}/suspend`, headers: auth });
      expect(res.statusCode).toBe(409);
    } finally { await close(); }
  });
});

describe('sessions open-folder', () => {
  it('POST /api/sessions/:id/open-folder returns 409 when cwd does not exist', async () => {
    const { server, sm, auth, close } = setup();
    try {
      // create() mkdirs the cwd, so remove it afterwards to simulate a folder
      // that disappeared while the tab was open.
      const cwd = join(root, 'gone');
      const id = sm.create({ tool: 'shell', cwd, cols: 80, rows: 24 });
      rmSync(cwd, { recursive: true, force: true });
      const res = await server.inject({
        method: 'POST', url: `/api/sessions/${id}/open-folder`, headers: auth,
      });
      expect(res.statusCode).toBe(409);
    } finally { await close(); }
  });
});

describe('sessions open-log-folder', () => {
  it('409 for an unknown tab, and when the log folder is gone; a path is never taken from the request', async () => {
    const { server, sm, auth, close } = setup();
    try {
      const post = (id: string) => server.inject({ method: 'POST', url: `/api/sessions/${id}/open-log-folder`, headers: auth });
      const missing = await post('missing');
      expect(missing.statusCode).toBe(409);
      expect(missing.json()).toEqual({ error: 'session not found' });
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      vi.spyOn(sm, 'logDirOf').mockReturnValue(join(root, 'no-such-log'));
      const gone = await post(id);
      expect(gone.statusCode).toBe(409);
      expect(gone.json()).toEqual({ error: 'path does not exist' });
    } finally { await close(); }
  });
});

describe('sessions restart', () => {
  it('POST /api/sessions/:id/restart kills + respawns + returns the new id', async () => {
    const { server, sm, store, auth, close } = setup();
    try {
      const oldId = sm.create({
        tool: 'claude', cwd: '.', cols: 80, rows: 24,
        paneId: 'pane-top-left', tabLabel: 'shell-1',
      });
      const res = await server.inject({
        method: 'POST', url: `/api/sessions/${oldId}/restart`, headers: auth,
        payload: { cols: 80, rows: 24 },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { id: string };
      expect(body.id).not.toBe(oldId);

      // Metadata preserved on the new row
      const newRow = store.getSession(body.id);
      expect(newRow?.tool).toBe('claude');
      expect(newRow?.paneId).toBe('pane-top-left');
      expect(newRow?.tabLabel).toBe('shell-1');
      expect(newRow?.status).toBe('running');

      // Old row is now exited (kill + create wired through SessionManager)
      expect(store.getSession(oldId)?.status).toBe('exited');
    } finally { await close(); }
  });

  it('POST /api/sessions/:id/restart returns 404 when the id is unknown', async () => {
    const { server, auth, close } = setup();
    try {
      const res = await server.inject({
        method: 'POST', url: '/api/sessions/does-not-exist/restart', headers: auth,
        payload: { cols: 80, rows: 24 },
      });
      expect(res.statusCode).toBe(404);
    } finally { await close(); }
  });
});

describe('an AI-only install (new installs have no cmd/Cursor/OpenCode tab)', () => {
  const post = (server: ReturnType<typeof setup>['server'], tool: string) => server.inject({
    method: 'POST', url: '/api/sessions', payload: { tool, cwd: join(root, 'x'), cols: 80, rows: 24 },
  });

  it('refuses a new cmd, Cursor or OpenCode tab', async () => {
    const { server, store, close } = setup({ aiOnly: true });
    try {
      for (const tool of ['shell', 'cursor', 'opencode']) {
        const res = await post(server, tool);
        expect(res.statusCode).toBe(409);
        expect(res.json()).toEqual({ error: 'tool-retired', tool });
      }
      expect(store.listSessions('running')).toHaveLength(0);
    } finally { await close(); }
  });

  it('refuses another spelling, or an AI tab whose command is something else', async () => {
    const { server, store, close } = setup({ aiOnly: true });
    try {
      for (const payload of [
        { tool: 'SHELL' },
        { tool: 'claude', command: 'shell' },
        { tool: 'claude', command: 'opencode' },
        { tool: 'codex', command: '"C:\\npm dir\\opencode.cmd"' },
        { tool: 'claude', command: 'powershell' },
      ]) {
        const res = await server.inject({
          method: 'POST', url: '/api/sessions', payload: { ...payload, cwd: join(root, 'x'), cols: 80, rows: 24 },
        });
        expect(res.statusCode, JSON.stringify(payload)).toBe(409);
      }
      expect(store.listSessions('running')).toHaveLength(0);
    } finally { await close(); }
  });

  it('still restarts a tab already in the database (탭 다시 시작)', async () => {
    const { server, sm, store, close } = setup({ aiOnly: true });
    try {
      const oldId = sm.create({ tool: 'shell', cwd: '.', cols: 80, rows: 24 });
      const res = await server.inject({
        method: 'POST', url: `/api/sessions/${oldId}/restart`, payload: { cols: 80, rows: 24 },
      });
      expect(res.statusCode).toBe(200);
      expect(store.getSession((res.json() as { id: string }).id)?.tool).toBe('shell');
    } finally { await close(); }
  });

  // 기존 사용자는 영향이 없어야 한다.
  it.each([{}, { aiOnly: false }])('an existing install opens them as before (%o)', async (extra) => {
    const { server, close } = setup(extra);
    try {
      expect((await post(server, 'shell')).statusCode).toBe(200);
    } finally { await close(); }
  });
});

describe('sessions write + resize', () => {
  it('POST /api/sessions/:id/input forwards data', async () => {
    const { server, sm, auth, close } = setup();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const res = await server.inject({
        method: 'POST', url: `/api/sessions/${id}/input`, headers: auth,
        payload: { data: 'hello\r' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
      const events = [...sm.readEvents(id, 1)];
      expect(events.find((e) => e.kind === 'input')?.payload).toMatchObject({ data: 'hello\r' });
    } finally { await close(); }
  });

  it('POST /api/sessions/:id/resize forwards', async () => {
    const { server, sm, auth, close } = setup();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      const res = await server.inject({
        method: 'POST', url: `/api/sessions/${id}/resize`, headers: auth,
        payload: { cols: 100, rows: 32 },
      });
      expect(res.statusCode).toBe(200);
      const events = [...sm.readEvents(id, 1)];
      expect(events.find((e) => e.kind === 'resize')?.payload).toMatchObject({ cols: 100, rows: 32 });
    } finally { await close(); }
  });
});

describe('sessions body schemas (resize, rename, move-pane, restart)', () => {
  const post = (server: ReturnType<typeof setup>['server'], id: string, op: string, payload?: unknown) =>
    server.inject({ method: 'POST', url: `/api/sessions/${id}/${op}`, ...(payload === undefined ? {} : { payload: payload as object }) });

  it('refuses a body without its fields (400) instead of acting on undefined', async () => {
    const { server, sm, store, close } = setup();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24, paneId: 'pane-left', tabLabel: 'keep' });
      for (const [op, payload] of [
        ['resize', {}], ['resize', { cols: 100 }], ['resize', { rows: 30 }],
        ['rename', {}], ['move-pane', {}], ['restart', {}], ['restart', { cols: 80 }],
      ] as const) {
        const res = await post(server, id, op, payload);
        expect(res.statusCode, `${op} ${JSON.stringify(payload)}`).toBe(400);
      }
      for (const op of ['resize', 'rename', 'move-pane', 'restart']) {
        expect((await post(server, id, op)).statusCode, `${op} without a body`).toBe(400);
      }
      expect(store.getSession(id)?.tabLabel).toBe('keep');
      expect(store.getSession(id)?.paneId).toBe('pane-left');
      expect(store.getSession(id)?.status).toBe('running');
    } finally { await close(); }
  });

  it('refuses wrong types', async () => {
    const { server, sm, close } = setup();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      expect((await post(server, id, 'resize', { cols: 'wide', rows: 24 })).statusCode).toBe(400);
      expect((await post(server, id, 'move-pane', { paneId: { a: 1 } })).statusCode).toBe(400);
      expect((await post(server, id, 'rename', { label: ['a', 'b'] })).statusCode).toBe(400);
    } finally { await close(); }
  });

  it('keeps taking what the app sends: extra fields, yoloMode left out or null', async () => {
    const { server, sm, store, close } = setup();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24, tabLabel: 'a' });
      expect((await post(server, id, 'resize', { cols: 100, rows: 32, extra: 1 })).statusCode).toBe(200);
      expect((await post(server, id, 'rename', { label: 'b', extra: 1 })).statusCode).toBe(200);
      expect(store.getSession(id)?.tabLabel).toBe('b');
      expect((await post(server, id, 'move-pane', { paneId: 'pane-right', extra: 1 })).statusCode).toBe(200);
      expect(store.getSession(id)?.paneId).toBe('pane-right');
      // JSON.stringify drops yoloMode: undefined; a client might send null.
      let cur = id;
      for (const body of [
        { cols: 80, rows: 24 },
        { cols: 80, rows: 24, yoloMode: null },
        { cols: 80, rows: 24, yoloMode: true, extra: 'x' },
      ]) {
        const res = await post(server, cur, 'restart', body);
        expect(res.statusCode, JSON.stringify(body)).toBe(200);
        cur = (res.json() as { id: string }).id;
        expect(store.getSession(cur)?.status).toBe('running');
      }
    } finally { await close(); }
  });

  it('rename keeps answering an empty label with 400', async () => {
    const { server, sm, close } = setup();
    try {
      const id = sm.create({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
      expect((await post(server, id, 'rename', { label: '' })).statusCode).toBe(400);
    } finally { await close(); }
  });
});

describe('GET /api/sessions/:id/last-screen', () => {
  it("gives a closed tab's last output at its size", async () => {
    const { server, sm, auth, close } = setup();
    try {
      const id = sm.create({ tool: 'shell', cwd: '.', cols: 90, rows: 20 });
      sm.suspend(id);
      const log = EventLog.open(join(root, 'sessions'), id);
      log.write({ ts: 2, kind: 'output', payload: { data: 'PS> dir\r\n' } });
      log.close();
      const res = await server.inject({ method: 'GET', url: `/api/sessions/${id}/last-screen`, headers: auth });
      expect(res.statusCode).toBe(200);
      const { steps } = res.json();
      expect(steps[0]).toEqual({ cols: 90, rows: 20 });
      expect(steps.at(-1)).toEqual({ data: 'PS> dir\r\n' });
    } finally { await close(); }
  });

  it('404 for an unknown id; an empty list when the log is gone, without recreating it', async () => {
    const { server, sm, auth, close } = setup();
    try {
      const miss = await server.inject({ method: 'GET', url: '/api/sessions/missing/last-screen', headers: auth });
      expect(miss.statusCode).toBe(404);
      const id = sm.create({ tool: 'shell', cwd: '.', cols: 80, rows: 24 });
      sm.suspend(id);
      const dir = join(root, 'sessions', id);
      rmSync(dir, { recursive: true, force: true });
      const res = await server.inject({ method: 'GET', url: `/api/sessions/${id}/last-screen`, headers: auth });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ steps: [] });
      expect(existsSync(dir)).toBe(false);
    } finally { await close(); }
  });
});

describe('GET /api/sessions/:id/info', () => {
  const V = '99999999-8888-4777-8666-555555555555';

  /** A daemon whose claude tabs get an id (V) and whose title lookup is a stub. */
  function infoSetup(
    title: (tool: string, id: string, cwd: string) => Promise<string | null> = async () => '제목',
    extraFlags = '',
  ) {
    const store = MetadataStore.open(join(root, 'session.db'));
    let nextId = 0;
    const conversations: ConversationDeps = { claudeCanName: () => true, claudeRecord: () => 'present', newId: () => V };
    const sm = new SessionManager({
      store,
      makePtyManager: (hooks) => new PtyManager(() => fakePty(), hooks),
      eventRoot: join(root, 'sessions'),
      now: () => 1000,
      idGen: () => `s-${++nextId}`,
      conversations,
      cliFlags: () => ({ yolo: false, extraFlags }),
    });
    const calls: [string, string, string][] = [];
    const server = buildServer({
      config: { token: 't', bind: '127.0.0.1', port: 0, dataPath: root },
      configPath: join(root, 'config.json'),
      sm, planner: new RestorePlanner({ store, eventRoot: join(root, 'sessions') }), store,
      conversationTitle: async (tool, id, cwd) => { calls.push([tool, id, cwd]); return title(tool, id, cwd); },
    });
    const get = (id: string) => server.inject({ method: 'GET', url: `/api/sessions/${id}/info` });
    return { server, sm, store, calls, get, close: async () => { await server.close(); store.close(); } };
  }

  it('returns what the app and the CLI know about a claude tab', async () => {
    const { sm, get, calls, close } = infoSetup();
    try {
      const cwd = join(root, 'proj');
      const id = sm.create({ tool: 'claude', cwd, cols: 80, rows: 24, tabLabel: '내 탭' });
      const res = await get(id);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        id, tabLabel: '내 탭', tool: 'claude', command: 'claude', profile: null, cwd,
        state: 'starting', createdAt: 1000, lastSeenAt: 1000,
        logDir: join(root, 'sessions', id),
        conversation: { id: V, title: '제목' },
      });
      expect(calls).toEqual([['claude', V, cwd]]);
    } finally { await close(); }
  });

  it('an unknown tab is 404; a tab with no CLI conversation says so and reads no file', async () => {
    const { sm, get, calls, close } = infoSetup();
    try {
      expect((await get('missing')).statusCode).toBe(404);
      const id = sm.create({ tool: 'shell', cwd: join(root, 'x'), cols: 80, rows: 24 });
      const body = (await get(id)).json();
      expect(body.tool).toBe('shell');
      expect(body.conversation).toBeNull();
      expect(calls).toEqual([]);
    } finally { await close(); }
  });

  it('agy: an id may be known but there is no title; no id yet reads nothing', async () => {
    const { sm, store, get, calls, close } = infoSetup(async () => null);
    try {
      const id = sm.create({ tool: 'agy' as 'claude', cwd: join(root, 'a'), cols: 80, rows: 24 });
      expect((await get(id)).json().conversation).toEqual({ id: null, title: null });
      expect(calls).toEqual([]);
      store.setCliSessionId(id, V);
      expect((await get(id)).json().conversation).toEqual({ id: V, title: null });
    } finally { await close(); }
  });

  it('shows the tracked id and title even when the user’s own flags choose the conversation (conversationOf says null then)', async () => {
    for (const tool of ['claude', 'codex', 'agy'] as const) {
      const { sm, store, get, calls, close } = infoSetup(async (_t, id) => `제목 ${id.slice(0, 4)}`, '--continue -c --resume');
      try {
        const id = sm.create({ tool: tool as 'claude', cwd: join(root, tool), cols: 80, rows: 24 }); // agy is not in the daemon's Tool type, but rows carry it
        store.setCliSessionId(id, V);
        // The reopen rule gives no id for these flags (claude, agy) …
        if (tool !== 'codex') expect(sm.conversationOf(sm.get(id)!)).toBeNull();
        // … but 정보 보기 shows what the app tracks.
        const body = (await get(id)).json();
        expect(body.conversation, tool).toEqual({ id: V, title: '제목 9999' });
        expect(calls.at(-1), tool).toEqual([tool, V, join(root, tool)]);
      } finally { await close(); }
      rmSync(join(root, 'session.db'), { force: true });
    }
  });

  it('a stored id that is not a conversation id is shown as none, and no file is asked about it', async () => {
    const { sm, store, get, calls, close } = infoSetup();
    try {
      const id = sm.create({ tool: 'claude', cwd: join(root, 'bad'), cols: 80, rows: 24 });
      calls.length = 0;
      store.setCliSessionId(id, '../../etc/passwd');
      expect((await get(id)).json().conversation).toEqual({ id: null, title: null });
      expect(calls).toEqual([]);
    } finally { await close(); }
  });

  it('a terminal tab with a stored id still has no conversation', async () => {
    const { sm, store, get, calls, close } = infoSetup();
    try {
      const id = sm.create({ tool: 'shell', cwd: join(root, 'sh'), cols: 80, rows: 24 });
      store.setCliSessionId(id, V);
      expect((await get(id)).json().conversation).toBeNull();
      expect(calls).toEqual([]);
    } finally { await close(); }
  });

  it('a failing title lookup is a missing title, not an error', async () => {
    const { sm, get, close } = infoSetup(async () => { throw new Error('disk'); });
    try {
      const id = sm.create({ tool: 'claude', cwd: join(root, 'c'), cols: 80, rows: 24 });
      const res = await get(id);
      expect(res.statusCode).toBe(200);
      expect(res.json().conversation).toEqual({ id: V, title: null });
    } finally { await close(); }
  });

  it('state follows the row: closed (a row 3.5.85 showed as 대기 too), ended', async () => {
    const { sm, store, get, close } = infoSetup();
    try {
      const a = sm.create({ tool: 'shell', cwd: join(root, 's1'), cols: 80, rows: 24 });
      expect((await get(a)).json().state).toBe('running');
      sm.suspend(a);
      expect((await get(a)).json().state).toBe('closed');

      const b = sm.create({ tool: 'shell', cwd: join(root, 's2'), cols: 80, rows: 24 });
      store.standbyOne(b, 2000);
      expect((await get(b)).json().state).toBe('closed');

      const c = sm.create({ tool: 'shell', cwd: join(root, 's3'), cols: 80, rows: 24 });
      sm.kill(c);
      expect((await get(c)).json().state).toBe('exited');
    } finally { await close(); }
  });

  it('logDir is the tab’s folder under the log root; asking never recreates a removed one', async () => {
    const { sm, get, close } = infoSetup();
    try {
      const id = sm.create({ tool: 'shell', cwd: join(root, 'l'), cols: 80, rows: 24 });
      const dir = join(root, 'sessions', id);
      expect((await get(id)).json().logDir).toBe(dir);
      sm.suspend(id);
      rmSync(dir, { recursive: true, force: true });
      expect((await get(id)).json().logDir).toBe(dir);
      expect(existsSync(dir)).toBe(false);
      expect(sm.logDirOf('missing')).toBeNull();
    } finally { await close(); }
  });

  it('refuses non-loopback callers', async () => {
    const { server, sm, close } = infoSetup();
    try {
      const id = sm.create({ tool: 'shell', cwd: join(root, 'n'), cols: 80, rows: 24 });
      const res = await server.inject({ method: 'GET', url: `/api/sessions/${id}/info`, remoteAddress: '10.0.0.5' });
      expect(res.statusCode).toBe(403);
    } finally { await close(); }
  });
});
