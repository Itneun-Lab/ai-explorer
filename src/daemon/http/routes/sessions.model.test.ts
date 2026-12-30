import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../../store/MetadataStore.js';
import { PtyManager, type FakePty } from '../../session/PtyManager.js';
import { SessionManager } from '../../session/SessionManager.js';
import { RestorePlanner } from '../../lifecycle/RestorePlanner.js';
import { beginToolUpdate, endToolUpdate } from '../../util/toolUpdateLock.js';
import { buildServer } from '../server.js';
import { registerSessionRoutes } from './sessions.js';

function fakePty(): FakePty {
  return { pid: 1, onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} };
}

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-routes-model-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** The session routes alone, with every CLI "installed": what is on this PC's PATH must not decide a test. */
function setup() {
  const store = MetadataStore.open(join(root, 'session.db'));
  let nextId = 0;
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager(() => fakePty(), hooks),
    eventRoot: join(root, 'sessions'),
    now: () => 1000,
    idGen: () => `s-${++nextId}`,
  });
  const server = Fastify();
  registerSessionRoutes(server, {
    sm,
    detectAvailability: async () => ({ claude: true, codex: true, agy: true, opencode: true }),
  });
  const create = (payload: object) => server.inject({
    method: 'POST', url: '/api/sessions', payload: { cwd: join(root, 'x'), cols: 80, rows: 24, ...payload },
  });
  const setModel = (id: string, payload?: object) => server.inject({
    method: 'POST', url: `/api/sessions/${id}/model`, ...(payload === undefined ? {} : { payload }),
  });
  return { server, sm, store, create, setModel, close: async () => { await server.close(); store.close(); } };
}

const DIM = { cols: 80, rows: 24 };

describe('POST /api/sessions — model and effort', () => {
  it('stores what a new tab asks for, including names with brackets and a slash', async () => {
    const t = setup();
    try {
      const a = await t.create({ tool: 'claude', model: 'claude-opus-5-5[1m]', effort: 'high' });
      expect(a.statusCode).toBe(200);
      expect(t.store.getSession((a.json() as { id: string }).id)).toMatchObject({ model: 'claude-opus-5-5[1m]', effort: 'high' });
      const b = await t.create({ tool: 'opencode', model: 'opencode/big-pickle', effort: null });
      expect(b.statusCode).toBe(200);
      expect(t.store.getSession((b.json() as { id: string }).id)).toMatchObject({ model: 'opencode/big-pickle', effort: null });
      const c = await t.create({ tool: 'codex', model: 'gpt-6.3-astra', effort: 'persistent' });
      expect(c.statusCode).toBe(200);
    } finally { await t.close(); }
  });

  it('a body without them, or with null, is as before; the other fields still get through', async () => {
    const t = setup();
    try {
      const a = await t.create({ tool: 'claude', tabLabel: '내 탭', paneId: 'pane-left', somethingElse: 1 });
      expect(a.statusCode).toBe(200);
      expect(t.store.getSession((a.json() as { id: string }).id)).toMatchObject({ tabLabel: '내 탭', paneId: 'pane-left', model: null, effort: null });
      const b = await t.create({ tool: 'claude', model: null, effort: null });
      expect(b.statusCode).toBe(200);
    } finally { await t.close(); }
  });

  it('refuses a model that could act as a flag or on the command line (400, no tab)', async () => {
    const t = setup();
    try {
      for (const model of ['-x', '--dangerously-skip-permissions', 'a b', 'a&b', 'a"b', 'a|b', '', 'x'.repeat(129)]) {
        const res = await t.create({ tool: 'claude', model });
        expect(res.statusCode, model).toBe(400);
      }
      expect(t.store.listSessions('running')).toHaveLength(0);
    } finally { await t.close(); }
  });

  it('refuses an effort the CLI doesn\'t have: wrong list, wrong shape, none for opencode and shell', async () => {
    const t = setup();
    try {
      const cases: Array<[string, string]> = [
        ['claude', 'none'], ['claude', 'ultra'], ['agy', 'ultra'], ['opencode', 'high'], ['shell', 'high'],
        ['codex', 'High'], ['codex', 'a-b'], ['codex', 'x'.repeat(17)], ['claude', 'high"'],
      ];
      for (const [tool, effort] of cases) {
        const res = await t.create({ tool, effort });
        expect(res.statusCode, `${tool} ${effort}`).toBe(400);
      }
      expect((await t.create({ tool: 'agy', effort: 'none' })).statusCode).toBe(200);
      expect(t.store.listSessions('running')).toHaveLength(1);
    } finally { await t.close(); }
  });

  it('a Korean message says why', async () => {
    const t = setup();
    try {
      const res = await t.create({ tool: 'claude', effort: 'none' });
      expect(res.json<{ error: string }>().error).toMatch(/강도/);
    } finally { await t.close(); }
  });
});

describe('POST /api/sessions/:id/model', () => {
  it('a running tab restarts on the new values; the old row keeps its own and the new tab replaces it', async () => {
    const t = setup();
    try {
      const old = t.sm.create({ tool: 'claude', cwd: join(root, 'x'), ...DIM, model: 'sonnet', effort: 'low', tabLabel: 'a' });
      const res = await t.setModel(old, { model: 'opus', effort: 'max', ...DIM });
      expect(res.statusCode).toBe(200);
      const { id } = res.json<{ id: string }>();
      expect(id).not.toBe(old);
      expect(t.store.getSession(id)).toMatchObject({ status: 'running', tabLabel: 'a', model: 'opus', effort: 'max' });
      expect(t.store.getSession(old)).toMatchObject({ status: 'exited', model: 'sonnet', effort: 'low' });
    } finally { await t.close(); }
  });

  it('null and null set the tab back to the CLI default', async () => {
    const t = setup();
    try {
      const old = t.sm.create({ tool: 'claude', cwd: join(root, 'x'), ...DIM, model: 'sonnet', effort: 'low' });
      const { id } = (await t.setModel(old, { model: null, effort: null, ...DIM })).json<{ id: string }>();
      expect(t.store.getSession(id)).toMatchObject({ model: null, effort: null });
    } finally { await t.close(); }
  });

  it('a tab that isn\'t running only has its row changed, and the sessions list is announced', async () => {
    const t = setup();
    try {
      let announced = 0;
      const id = t.sm.create({ tool: 'claude', cwd: join(root, 'x'), ...DIM, model: 'sonnet' });
      t.sm.suspend(id);
      t.sm.onMutation(() => { announced++; });
      const res = await t.setModel(id, { model: 'haiku', effort: 'high', ...DIM });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ id });
      expect(t.store.getSession(id)).toMatchObject({ status: 'orphaned', model: 'haiku', effort: 'high' });
      expect(t.store.listSessions('running')).toHaveLength(0);
      expect(announced).toBe(1);
      // A closed (exited) tab is the same.
      t.sm.kill(id);
      expect((await t.setModel(id, { model: null, effort: null, ...DIM })).statusCode).toBe(200);
      expect(t.store.getSession(id)).toMatchObject({ model: null, effort: null });
    } finally { await t.close(); }
  });

  it('a tab id that was already replaced: the same values answer with the new tab, other values are 409 and change nothing', async () => {
    const t = setup();
    try {
      const old = t.sm.create({ tool: 'claude', cwd: join(root, 'x'), ...DIM, model: 'sonnet', effort: 'low' });
      const first = await t.setModel(old, { model: 'opus', effort: 'max', ...DIM });
      const { id } = first.json<{ id: string }>();
      const again = await t.setModel(old, { model: 'opus', effort: 'max', ...DIM });
      expect([again.statusCode, again.json()]).toEqual([200, { id }]);
      const other = await t.setModel(old, { model: 'haiku', effort: null, ...DIM });
      expect([other.statusCode, other.json()]).toEqual([409, { error: 'tab-replaced' }]);
      // Neither the new tab nor the old row took the refused values, and no third tab opened.
      expect(t.store.getSession(id)).toMatchObject({ status: 'running', model: 'opus', effort: 'max' });
      expect(t.store.getSession(old)).toMatchObject({ status: 'exited', model: 'sonnet', effort: 'low' });
      expect(t.store.listSessions('running')).toHaveLength(1);
    } finally { await t.close(); }
  });

  it('two changes of one tab at once: one applies, the other is 409 (same values: both answer the new tab)', async () => {
    const t = setup();
    try {
      const a = t.sm.create({ tool: 'claude', cwd: join(root, 'x'), ...DIM });
      const [r1, r2] = await Promise.all([
        t.setModel(a, { model: 'opus', effort: null, ...DIM }),
        t.setModel(a, { model: 'haiku', effort: null, ...DIM }),
      ]);
      expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 409]);
      const winner = r1.statusCode === 200 ? r1 : r2;
      expect(r1.statusCode === 409 ? r1.json() : r2.json()).toEqual({ error: 'tab-replaced' });
      const { id } = winner.json<{ id: string }>();
      expect(t.store.getSession(id)?.model).toBe(winner === r1 ? 'opus' : 'haiku');
      expect(t.store.listSessions('running')).toHaveLength(1);

      const b = t.sm.create({ tool: 'claude', cwd: join(root, 'x'), ...DIM });
      const [s1, s2] = await Promise.all([
        t.setModel(b, { model: 'opus', effort: 'high', ...DIM }),
        t.setModel(b, { model: 'opus', effort: 'high', ...DIM }),
      ]);
      expect([s1.statusCode, s2.statusCode]).toEqual([200, 200]);
      expect(s1.json()).toEqual(s2.json());
      expect(t.store.listSessions('running')).toHaveLength(2);
    } finally { await t.close(); }
  });

  it('an unknown tab is 404', async () => {
    const t = setup();
    try {
      expect((await t.setModel('missing', { model: 'opus', effort: null, ...DIM })).statusCode).toBe(404);
    } finally { await t.close(); }
  });

  it('a shell tab, and a CLI tab started through another command, can\'t (400, nothing changes)', async () => {
    const t = setup();
    try {
      const shell = t.sm.create({ tool: 'shell', cwd: join(root, 'x'), ...DIM });
      const dev = t.sm.create({ tool: 'claude', command: 'claude-dev', cwd: join(root, 'x'), ...DIM });
      for (const id of [shell, dev]) {
        const res = await t.setModel(id, { model: 'opus', effort: null, ...DIM });
        expect(res.statusCode, id).toBe(400);
        expect(res.json<{ error: string }>().error).toMatch(/모델/);
        expect(t.store.getSession(id), id).toMatchObject({ status: 'running', model: null });
      }
      expect(t.store.listSessions('running')).toHaveLength(2);
    } finally { await t.close(); }
  });

  it('refuses a value that fails the check, or an effort this CLI hasn\'t, and the tab stays as it is', async () => {
    const t = setup();
    try {
      const claude = t.sm.create({ tool: 'claude', cwd: join(root, 'x'), ...DIM, model: 'sonnet' });
      const opencode = t.sm.create({ tool: 'opencode', cwd: join(root, 'x'), ...DIM });
      const bad: Array<[string, object]> = [
        [claude, { model: '-x', effort: null }],
        [claude, { model: 'a b', effort: null }],
        [claude, { model: 'opus', effort: 'none' }],
        [claude, { model: 'opus', effort: 'High' }],
        [opencode, { model: 'a/b', effort: 'high' }],
      ];
      for (const [id, body] of bad) {
        expect((await t.setModel(id, { ...body, ...DIM })).statusCode, JSON.stringify(body)).toBe(400);
      }
      expect(t.store.getSession(claude)).toMatchObject({ status: 'running', model: 'sonnet' });
      expect(t.store.listSessions('running')).toHaveLength(2);
    } finally { await t.close(); }
  });

  it('refuses a body without its fields', async () => {
    const t = setup();
    try {
      const id = t.sm.create({ tool: 'claude', cwd: join(root, 'x'), ...DIM });
      for (const body of [{}, { model: 'opus' }, { model: 'opus', effort: null }, { effort: null, ...DIM }, { model: { a: 1 }, effort: null, ...DIM }]) {
        expect((await t.setModel(id, body)).statusCode, JSON.stringify(body)).toBe(400);
      }
      expect((await t.setModel(id)).statusCode).toBe(400);
      expect(t.store.getSession(id)).toMatchObject({ status: 'running', model: null });
    } finally { await t.close(); }
  });

  it('while the app updates that CLI a running tab is left as it is (409) and no value changes', async () => {
    const t = setup();
    try {
      const id = t.sm.create({ tool: 'claude', cwd: join(root, 'x'), ...DIM, model: 'sonnet', effort: 'low' });
      expect(beginToolUpdate('claude')).toBe(true);
      try {
        const res = await t.setModel(id, { model: 'opus', effort: 'max', ...DIM });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toEqual({ error: 'tool-updating', tool: 'claude' });
      } finally { endToolUpdate('claude'); }
      expect(t.store.getSession(id)).toMatchObject({ status: 'running', model: 'sonnet', effort: 'low' });
      expect(t.store.listSessions('running')).toHaveLength(1);
    } finally { await t.close(); }
  });
});

describe('GET /api/models/:tool in the daemon', () => {
  it('is registered next to the others (claude\'s list needs no CLI); an unknown tool is 400', async () => {
    const store = MetadataStore.open(join(root, 'session.db'));
    const sm = new SessionManager({
      store,
      makePtyManager: (hooks) => new PtyManager(() => fakePty(), hooks),
      eventRoot: join(root, 'sessions'),
      now: () => 1000,
      idGen: () => 's-1',
    });
    const server = buildServer({
      config: { token: 't', bind: '127.0.0.1', port: 0, dataPath: root },
      configPath: join(root, 'config.json'),
      sm, planner: new RestorePlanner({ store, eventRoot: join(root, 'sessions') }), store,
    });
    try {
      const ok = await server.inject({ method: 'GET', url: '/api/models/claude' });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().models).toContainEqual({ id: 'opus', label: '최신 Opus' });
      expect((await server.inject({ method: 'GET', url: '/api/models/shell' })).statusCode).toBe(400);
    } finally { await server.close(); store.close(); }
  });
});
