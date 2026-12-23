import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../../store/MetadataStore.js';
import { PtyManager, type FakePty } from '../../session/PtyManager.js';
import { SessionManager } from '../../session/SessionManager.js';
import { RestorePlanner } from '../../lifecycle/RestorePlanner.js';
import { buildServer } from '../server.js';
import { GroupView } from './groups.js';

function fakePty(): FakePty {
  return { pid: 1, onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} };
}

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-groups-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function setup() {
  const store = MetadataStore.open(join(root, 'session.db'));
  let n = 0;
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager(() => fakePty(), hooks),
    eventRoot: join(root, 'sessions'),
    now: () => 1,
    idGen: () => `s${++n}`,
  });
  const planner = new RestorePlanner({ store, eventRoot: join(root, 'sessions') });
  const groupView = new GroupView();
  const server = buildServer({
    config: { token: 't', bind: '127.0.0.1', port: 0, dataPath: root },
    configPath: join(root, 'config.json'),
    sm, planner, store, groupView,
  });
  return { server, store, sm, groupView, close: async () => { await server.close(); store.close(); } };
}

describe('세로탭 그룹 routes', () => {
  it('creates groups in order and lists them with the saved screen', async () => {
    const { server, close } = setup();
    const a = await server.inject({ method: 'POST', url: '/api/groups', payload: { name: ' A ', layout: 'four' } });
    const b = await server.inject({ method: 'POST', url: '/api/groups', payload: { name: 'B', layout: 'two' } });
    expect(a.statusCode).toBe(200);
    const ga = a.json().group;
    expect(ga).toMatchObject({ name: 'A', layout: 'four', sortOrder: 1, collapsed: false });
    expect(b.json().group.sortOrder).toBe(2);
    const list = await server.inject({ method: 'GET', url: '/api/groups' });
    expect(list.json()).toEqual({ groups: [ga, b.json().group], screen: null });
    await close();
  });

  it('rejects a bad layout or empty name', async () => {
    const { server, close } = setup();
    expect((await server.inject({ method: 'POST', url: '/api/groups', payload: { name: 'A', layout: 'six' } })).statusCode).toBe(400);
    expect((await server.inject({ method: 'POST', url: '/api/groups', payload: { name: '', layout: 'two' } })).statusCode).toBe(400);
    await close();
  });

  it('takes a colour on create and patch, clears it with null, rejects unknown ones', async () => {
    const { server, store, close } = setup();
    const plain = (await server.inject({ method: 'POST', url: '/api/groups', payload: { name: 'A', layout: 'two' } })).json().group;
    expect(plain.color).toBeNull();
    const c = await server.inject({ method: 'POST', url: '/api/groups', payload: { name: 'B', layout: 'two', color: 'purple' } });
    expect(c.json().group.color).toBe('purple');
    expect((await server.inject({ method: 'POST', url: '/api/groups', payload: { name: 'C', layout: 'two', color: '#fff' } })).statusCode).toBe(400);
    expect((await server.inject({ method: 'PATCH', url: `/api/groups/${plain.id}`, payload: { color: 'red' } })).statusCode).toBe(200);
    expect(store.listGroups()[0]!.color).toBe('red');
    expect((await server.inject({ method: 'PATCH', url: `/api/groups/${plain.id}`, payload: { color: null } })).statusCode).toBe(200);
    expect(store.listGroups()[0]!.color).toBeNull();
    expect((await server.inject({ method: 'PATCH', url: `/api/groups/${plain.id}`, payload: { color: 'teal' } })).statusCode).toBe(400);
    await close();
  });

  it('patches a group and 404s an unknown one', async () => {
    const { server, store, close } = setup();
    const id = (await server.inject({ method: 'POST', url: '/api/groups', payload: { name: 'A', layout: 'four' } })).json().group.id;
    const ok = await server.inject({ method: 'PATCH', url: `/api/groups/${id}`, payload: { layout: 'two', collapsed: true } });
    expect(ok.statusCode).toBe(200);
    expect(store.listGroups()[0]).toMatchObject({ layout: 'two', collapsed: true });
    expect((await server.inject({ method: 'PATCH', url: '/api/groups/nope', payload: { name: 'x' } })).statusCode).toBe(404);
    await close();
  });

  it('closes a group with a time and reopens it with null; rejects other types', async () => {
    const { server, store, close } = setup();
    const created = (await server.inject({ method: 'POST', url: '/api/groups', payload: { name: 'A', layout: 'two' } })).json().group;
    expect(created.closedAt).toBeNull();
    const patch = (payload: unknown) => server.inject({ method: 'PATCH', url: `/api/groups/${created.id}`, payload: payload as object });
    expect((await patch({ closedAt: 1700000000000 })).statusCode).toBe(200);
    expect(store.listGroups()[0]!.closedAt).toBe(1700000000000);
    expect((await server.inject({ method: 'GET', url: '/api/groups' })).json().groups[0].closedAt).toBe(1700000000000);
    // Other patches leave the closed time alone.
    expect((await patch({ collapsed: true })).statusCode).toBe(200);
    expect(store.listGroups()[0]!.closedAt).toBe(1700000000000);
    // null reopens (it must stay null, not be coerced to 0).
    expect((await patch({ closedAt: null })).statusCode).toBe(200);
    expect(store.listGroups()[0]!.closedAt).toBeNull();
    for (const bad of ['abc', 1.5, -1, {}, [1, 2]]) {
      expect((await patch({ closedAt: bad })).statusCode).toBe(400);
    }
    expect(store.listGroups()[0]!.closedAt).toBeNull();
    await close();
  });

  it('a tab started in a closed group opens it again', async () => {
    const { server, sm, store, close } = setup();
    const id = (await server.inject({ method: 'POST', url: '/api/groups', payload: { name: 'A', layout: 'four' } })).json().group.id;
    await server.inject({ method: 'PATCH', url: `/api/groups/${id}`, payload: { closedAt: 5 } });
    sm.create({ tool: 'shell', cwd: join(root, 'w'), cols: 80, rows: 24, groupId: id, groupSlot: 1 });
    expect(store.listGroups()[0]!.closedAt).toBeNull();
    await close();
  });

  it('deleting a group keeps its tabs, ungrouped', async () => {
    const { server, sm, store, close } = setup();
    const id = (await server.inject({ method: 'POST', url: '/api/groups', payload: { name: 'A', layout: 'four' } })).json().group.id;
    const sid = sm.create({ tool: 'shell', cwd: join(root, 'w'), cols: 80, rows: 24, groupId: id, groupSlot: 0 });
    expect((await server.inject({ method: 'DELETE', url: `/api/groups/${id}` })).statusCode).toBe(200);
    expect(store.getSession(sid)).toMatchObject({ status: 'running', groupId: null, groupSlot: null });
    expect((await server.inject({ method: 'DELETE', url: `/api/groups/${id}` })).statusCode).toBe(404);
    await close();
  });

  it('applies slot moves and records the screen and visible tabs', async () => {
    const { server, sm, store, groupView, close } = setup();
    const a = sm.create({ tool: 'shell', cwd: join(root, 'w'), cols: 80, rows: 24 });
    const r = await server.inject({ method: 'POST', url: '/api/sessions/group-moves', payload: { moves: [{ id: a, groupId: 'g1', slot: 2 }] } });
    expect(r.statusCode).toBe(200);
    expect(store.getSession(a)).toMatchObject({ groupId: 'g1', groupSlot: 2 });
    const bad = await server.inject({ method: 'POST', url: '/api/sessions/group-moves', payload: { moves: [{ id: a, groupId: 'g1', slot: 9 }] } });
    expect(bad.statusCode).toBe(400);

    await server.inject({ method: 'PUT', url: '/api/groups/view', payload: { screen: 'g:g1', visible: [a] } });
    expect(groupView.isVisible(a)).toBe(true);
    expect((await server.inject({ method: 'GET', url: '/api/groups' })).json().screen).toBe('g:g1');
    await server.inject({ method: 'PUT', url: '/api/groups/view', payload: { screen: null, visible: [] } });
    expect(groupView.isVisible(a)).toBe(false);
    await close();
  });
});
