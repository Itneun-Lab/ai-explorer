import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../store/MetadataStore.js';
import { effectiveCliFlags } from '../config/cliOptions.js';
import { PtyManager, type FakePty } from './PtyManager.js';
import { SessionManager, type ConversationDeps } from './SessionManager.js';

const U = '11111111-2222-4333-8444-555555555555';
const V = '99999999-8888-4777-8666-555555555555';
const DIM = { cols: 80, rows: 24 };

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-tabmodel-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function fakePty(): FakePty {
  return { pid: 1, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() };
}

/** A manager whose launch flags are the real ones (effectiveCliFlags) and whose
 *  PTYs are fakes that record the command line each tab starts with. */
function setup(extraArgs?: string) {
  const store = MetadataStore.open(join(root, 'session.db'));
  const lines: string[] = [];
  let n = 0;
  const conversations: ConversationDeps = { claudeCanName: () => true, claudeRecord: () => 'present', newId: () => V };
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager((_s, a) => { lines.push(a[1]!.replace(/^.* & /, '')); return fakePty(); }, hooks),
    eventRoot: join(root, 'sessions'),
    now: () => 1000,
    idGen: () => `s${++n}`,
    cliFlags: (tool, tab) => effectiveCliFlags(
      tool, extraArgs ? { claude: { extraArgs }, codex: { extraArgs } } : undefined, false, undefined, undefined, tab,
    ),
    conversations,
  });
  const cwd = join(root, 'w');
  return { sm, store, lines, cwd, close: () => store.close() };
}

describe('SessionManager — tab model and effort at create', () => {
  it('a new tab starts with the flags and keeps the values on its row', () => {
    const t = setup();
    try {
      const id = t.sm.create({ tool: 'claude', cwd: t.cwd, ...DIM, model: 'opus', effort: 'high' });
      expect(t.lines[0]).toBe(`claude --model opus --effort high --session-id ${V}`);
      expect(t.store.getSession(id)).toMatchObject({ model: 'opus', effort: 'high' });
      const plain = t.sm.create({ tool: 'claude', cwd: t.cwd, ...DIM });
      expect(t.lines[1]).toBe(`claude --session-id ${V}`);
      expect(t.store.getSession(plain)).toMatchObject({ model: null, effort: null });
    } finally { t.close(); }
  });

  it('a value that fails the check is not stored and not started with; the valid one still is', () => {
    const t = setup();
    try {
      const id = t.sm.create({ tool: 'claude', cwd: t.cwd, ...DIM, model: '--dangerously-skip-permissions', effort: 'none' });
      expect(t.lines[0]).toBe(`claude --session-id ${V}`);
      expect(t.store.getSession(id)).toMatchObject({ model: null, effort: null });
      const half = t.sm.create({ tool: 'claude', cwd: t.cwd, ...DIM, model: 'a b', effort: 'max' });
      expect(t.lines[1]).toBe(`claude --effort max --session-id ${V}`);
      expect(t.store.getSession(half)).toMatchObject({ model: null, effort: 'max' });
    } finally { t.close(); }
  });

  it('a shell tab, and a CLI tab started through another command, store and run nothing of it', () => {
    const t = setup();
    try {
      const a = t.sm.create({ tool: 'shell', cwd: t.cwd, ...DIM, model: 'opus', effort: 'high' });
      const b = t.sm.create({ tool: 'claude', command: 'claude-dev', cwd: t.cwd, ...DIM, model: 'opus' });
      expect(t.lines[1]).toBe('claude-dev');
      for (const id of [a, b]) expect(t.store.getSession(id), id).toMatchObject({ model: null, effort: null });
    } finally { t.close(); }
  });

  it('replaces the user\'s own --model, in both halves of resume ... || fresh', () => {
    const t = setup('--model sonnet --verbose');
    try {
      t.store.createSession({ id: 'o', tool: 'claude', cwd: t.cwd, cliSessionId: U, model: 'opus' }, 500);
      t.store.markRunningAsOrphaned(600);
      t.sm.acceptRestore('o', DIM);
      const side = '--model opus --verbose';
      expect(t.lines[0]).toBe(`claude ${side} --resume ${U} || claude ${side} --session-id ${U}`);
    } finally { t.close(); }
  });

  it('codex: the flags come after resume <id> and are in the fresh start too', () => {
    const t = setup();
    try {
      t.store.createSession({ id: 'o', tool: 'codex', cwd: t.cwd, cliSessionId: U, model: 'gpt-6.3-astra', effort: 'xhigh' }, 500);
      t.store.markRunningAsOrphaned(600);
      t.sm.acceptRestore('o', DIM);
      const flags = '--no-daemon -m gpt-6.3-astra -c model_reasoning_effort="xhigh"';
      expect(t.lines[0]).toBe(`codex resume ${U} ${flags} || codex ${flags}`);
    } finally { t.close(); }
  });
});

describe('SessionManager — a replacement keeps the tab\'s model and effort', () => {
  const orphan = (t: ReturnType<typeof setup>, tool: 'claude' | 'codex', model: string | null, effort: string | null): string => {
    t.store.createSession({ id: `o-${tool}`, tool, cwd: t.cwd, cliSessionId: U, model, effort }, 500);
    t.store.markRunningAsOrphaned(600);
    return `o-${tool}`;
  };

  it('restore (closed tab, client or schedule) opens the new row on the same values', () => {
    for (const origin of ['client', 'schedule'] as const) {
      const t = setup();
      try {
        const nid = t.sm.acceptRestore(orphan(t, 'claude', 'opus', 'high'), DIM, origin)!;
        expect(t.store.getSession(nid), origin).toMatchObject({ model: 'opus', effort: 'high' });
        expect(t.lines[0], origin).toContain('--model opus --effort high');
      } finally { t.close(); }
      rmSync(join(root, 'session.db'), { force: true });
    }
  });

  it('restart without an override opens the new row on the old values', () => {
    const t = setup();
    try {
      const id = t.sm.create({ tool: 'claude', cwd: t.cwd, ...DIM, model: 'sonnet', effort: 'low' });
      const nid = t.sm.restart(id, DIM)!;
      expect(t.store.getSession(nid)).toMatchObject({ model: 'sonnet', effort: 'low' });
      expect(t.lines[1]).toContain('--model sonnet --effort low');
    } finally { t.close(); }
  });

  it('restart with an override applies it to the new row only; the old row keeps its own', () => {
    const t = setup();
    try {
      const id = t.sm.create({ tool: 'claude', cwd: t.cwd, ...DIM, model: 'sonnet', effort: 'low' });
      const nid = t.sm.restart(id, DIM, 'client', { model: 'opus', effort: 'max' })!;
      expect(t.store.getSession(nid)).toMatchObject({ model: 'opus', effort: 'max' });
      expect(t.store.getSession(id)).toMatchObject({ model: 'sonnet', effort: 'low' });
      expect(t.lines[1]).toContain('--model opus --effort max');
      expect(t.lines[1]).not.toContain('sonnet');
    } finally { t.close(); }
  });

  it('an override of null and null goes back to the CLI default (the old values do not come back)', () => {
    const t = setup();
    try {
      const id = t.sm.create({ tool: 'claude', cwd: t.cwd, ...DIM, model: 'sonnet', effort: 'low' });
      const nid = t.sm.restart(id, DIM, 'client', { model: null, effort: null })!;
      expect(t.store.getSession(nid)).toMatchObject({ model: null, effort: null });
      expect(t.lines[1]).not.toContain('--model');
      expect(t.lines[1]).not.toContain('--effort');
    } finally { t.close(); }
  });

  it('asked again for a tab already replaced: the same values land on the new tab, other values are not applied', () => {
    const t = setup();
    try {
      const id = t.sm.create({ tool: 'claude', cwd: t.cwd, ...DIM, model: 'sonnet', effort: 'low' });
      const nid = t.sm.restart(id, DIM, 'client', { model: 'opus', effort: 'max' })!;
      expect(t.sm.replacementOf(id)).toBe(nid);
      const opened = t.lines.length;
      // The same values (or none asked for): the tab that is already there.
      expect(t.sm.restart(id, DIM, 'client', { model: 'opus', effort: 'max' })).toBe(nid);
      expect(t.sm.restart(id, DIM)).toBe(nid);
      // Other values: not applied, and not answered as if they were.
      expect(t.sm.restart(id, DIM, 'client', { model: 'haiku', effort: null })).toBeNull();
      expect(t.sm.restart(id, DIM, 'client', { model: null, effort: null })).toBeNull();
      expect(t.lines).toHaveLength(opened);
      expect(t.store.getSession(nid)).toMatchObject({ status: 'running', model: 'opus', effort: 'max' });
      expect(t.store.listSessions('running')).toHaveLength(1);
    } finally { t.close(); }
  });

  it('replacementOf: null for a tab that was not replaced, or whose replacement has ended', () => {
    const t = setup();
    try {
      const id = t.sm.create({ tool: 'claude', cwd: t.cwd, ...DIM });
      expect(t.sm.replacementOf(id)).toBeNull();
      expect(t.sm.replacementOf('missing')).toBeNull();
      const nid = t.sm.restart(id, DIM)!;
      expect(t.sm.replacementOf(id)).toBe(nid);
      t.sm.kill(nid);
      expect(t.sm.replacementOf(id)).toBeNull();
    } finally { t.close(); }
  });

  it('an override can set one and clear the other', () => {
    const t = setup();
    try {
      const id = t.sm.create({ tool: 'claude', cwd: t.cwd, ...DIM, model: 'sonnet', effort: 'low' });
      const nid = t.sm.restart(id, DIM, 'client', { model: 'haiku', effort: null })!;
      expect(t.store.getSession(nid)).toMatchObject({ model: 'haiku', effort: null });
    } finally { t.close(); }
  });

  it('a restart that is not possible changes no row (not running: null, nothing opened)', () => {
    const t = setup();
    try {
      const o = orphan(t, 'claude', 'sonnet', 'low');
      expect(t.sm.restart(o, DIM, 'client', { model: 'opus', effort: null })).toBeNull();
      expect(t.store.getSession(o)).toMatchObject({ model: 'sonnet', effort: 'low', status: 'orphaned' });
      expect(t.lines).toEqual([]);
      expect(t.sm.restart('missing', DIM, 'client', { model: 'opus', effort: null })).toBeNull();
    } finally { t.close(); }
  });

  it('a schedule\'s strict restart that can\'t resume leaves the tab and its values alone', () => {
    const t = setup();
    try {
      // No conversation id yet: nothing to resume strictly.
      const id = t.sm.create({ tool: 'codex', cwd: t.cwd, ...DIM, model: 'gpt-6.3-astra' });
      expect(t.sm.restart(id, DIM, 'schedule', { model: 'x', effort: null })).toBeNull();
      expect(t.store.getSession(id)).toMatchObject({ model: 'gpt-6.3-astra', status: 'running' });
    } finally { t.close(); }
  });

  it('a closed tab reopened for good (reopenExited) keeps the values', () => {
    const t = setup();
    try {
      t.store.createSession({ id: 'x', tool: 'claude', cwd: t.cwd, cliSessionId: U, model: 'opus', effort: 'high' }, 500);
      t.store.closeSession('x', 0, 600);
      const nid = t.sm.reopenExited('x', DIM, 'client')!;
      expect(t.store.getSession(nid)).toMatchObject({ model: 'opus', effort: 'high' });
      expect(t.lines[0]).toContain('--model opus --effort high');
    } finally { t.close(); }
  });

  it('a schedule\'s reopen of a closed tab (strict) keeps the values and has no fresh-start fallback', () => {
    const t = setup();
    try {
      t.store.createSession({ id: 'x', tool: 'claude', cwd: t.cwd, cliSessionId: U, model: 'opus', effort: 'high' }, 500);
      t.store.closeSession('x', 0, 600);
      const nid = t.sm.reopenExited('x', DIM, 'schedule')!;
      expect(t.store.getSession(nid)).toMatchObject({ model: 'opus', effort: 'high' });
      expect(t.lines[0]).toBe(`claude --model opus --effort high --resume ${U}`);
      expect(t.lines[0]).not.toContain('||');
    } finally { t.close(); }
  });

  it('a hand-edited row with a bad value starts on the default, and the next row is clean', () => {
    const t = setup();
    try {
      t.store.createSession({ id: 'bad', tool: 'claude', cwd: t.cwd, cliSessionId: U, model: 'x & del *', effort: 'banana' }, 500);
      t.store.markRunningAsOrphaned(600);
      const nid = t.sm.acceptRestore('bad', DIM)!;
      expect(t.lines[0]).toBe(`claude --resume ${U} || claude --session-id ${U}`);
      expect(t.store.getSession(nid)).toMatchObject({ model: null, effort: null });
    } finally { t.close(); }
  });

  it('setTabModel changes a closed tab\'s row and announces it; an unknown tab is false', () => {
    const t = setup();
    try {
      let announced = 0;
      t.sm.onMutation(() => { announced++; });
      const o = orphan(t, 'claude', null, null);
      expect(t.sm.setTabModel(o, 'opus', 'high')).toBe(true);
      expect(t.store.getSession(o)).toMatchObject({ model: 'opus', effort: 'high', status: 'orphaned' });
      expect(t.sm.setTabModel('missing', 'opus', null)).toBe(false);
      expect(announced).toBe(1);
    } finally { t.close(); }
  });
});
