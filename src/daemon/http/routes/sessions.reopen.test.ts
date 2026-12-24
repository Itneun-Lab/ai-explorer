import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../../store/MetadataStore.js';
import { PtyManager, type FakePty } from '../../session/PtyManager.js';
import { SessionManager, type ConversationDeps } from '../../session/SessionManager.js';
import type { RecordState } from '../../session/conversations.js';
import { registerSessionRoutes } from './sessions.js';

/**
 * 닫은 탭 다시 열기 (Ctrl+Shift+T) sends the closed tab's conversation id
 * with `resume: true`: the new tab must start on that conversation, not on
 * the folder's newest one (a second tab on the folder may own that).
 */
const U = '11111111-2222-4333-8444-555555555555';
const V = '99999999-8888-4777-8666-555555555555';

function fakePty(): FakePty {
  return { pid: 1, onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} };
}

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-routes-reopen-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function setup(opts: { canName?: boolean; record?: RecordState } = {}) {
  const store = MetadataStore.open(join(root, 'session.db'));
  const lines: string[] = [];
  let nextId = 0;
  const conversations: ConversationDeps = {
    claudeCanName: () => opts.canName ?? true,
    claudeRecord: () => opts.record ?? 'present',
    newId: () => V,
  };
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager((_s, a) => { lines.push(a[1]!.replace(/^.* & /, '')); return fakePty(); }, hooks),
    eventRoot: join(root, 'sessions'),
    now: () => 1000,
    idGen: () => `s-${++nextId}`,
    cliFlags: () => ({ yolo: false, extraFlags: '' }),
    conversations,
  });
  const server = Fastify();
  registerSessionRoutes(server, {
    sm,
    detectAvailability: async () => ({ claude: true, codex: true, agy: true, opencode: true }),
  });
  const create = async (payload: object): Promise<string> => {
    const res = await server.inject({
      method: 'POST', url: '/api/sessions', payload: { cwd: join(root, 'x'), cols: 80, rows: 24, ...payload },
    });
    expect(res.statusCode).toBe(200);
    return (res.json() as { id: string }).id;
  };
  return { store, lines, create, close: async () => { await server.close(); store.close(); } };
}

describe('POST /api/sessions — conversationId (닫은 탭 다시 열기)', () => {
  it('a claude tab opened with the closed tab’s id resumes that conversation and keeps the id', async () => {
    const t = setup();
    try {
      const id = await t.create({ tool: 'claude', resume: true, conversationId: U });
      expect(t.lines[0]).toBe(`claude --resume ${U} || claude --session-id ${U}`);
      expect(t.store.getSession(id)?.cliSessionId).toBe(U);
    } finally { await t.close(); }
  });

  it('a codex tab resumes it by id too, never `resume --last`', async () => {
    const t = setup();
    try {
      const id = await t.create({ tool: 'codex', resume: true, conversationId: U });
      expect(t.lines[0]).toBe(`codex resume ${U} || codex`);
      expect(t.store.getSession(id)?.cliSessionId).toBe(U);
    } finally { await t.close(); }
  });

  it('no record of that conversation (nothing was sent in it): a new one under the same id, never --continue', async () => {
    const t = setup({ record: 'absent' });
    try {
      const id = await t.create({ tool: 'claude', resume: true, conversationId: U });
      expect(t.lines[0]).toBe(`claude --session-id ${U}`);
      expect(t.store.getSession(id)?.cliSessionId).toBe(U);
    } finally { await t.close(); }
  });

  it('a closed tab from before ids (no conversationId) reopens as it did: the folder’s newest', async () => {
    const t = setup();
    try {
      const id = await t.create({ tool: 'claude', resume: true });
      expect(t.lines[0]).toBe('claude --continue || claude');
      expect(t.store.getSession(id)?.cliSessionId).toBeNull();
      await t.create({ tool: 'claude', resume: true, conversationId: null });
      expect(t.lines[1]).toBe('claude --continue || claude');
    } finally { await t.close(); }
  });

  it('something that is not a conversation id never reaches the command line', async () => {
    const t = setup();
    try {
      for (const bad of ['x & calc', '--dangerously-skip-permissions', 'not-a-uuid', `${U}; calc`]) {
        const id = await t.create({ tool: 'claude', resume: true, conversationId: bad });
        expect(t.store.getSession(id)?.cliSessionId).toBeNull();
      }
      expect(t.lines).toEqual(Array(4).fill('claude --continue || claude'));
    } finally { await t.close(); }
  });
});
