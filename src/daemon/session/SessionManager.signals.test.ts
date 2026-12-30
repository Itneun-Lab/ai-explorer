import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../store/MetadataStore.js';
import { PtyManager, type FakePty } from './PtyManager.js';
import { SessionManager } from './SessionManager.js';
import { SignalHub } from './signalHub.js';
import type { WorkInfo } from './workState.js';

const U = '11111111-2222-4333-8444-555555555555';
const V = '99999999-8888-4777-8666-555555555555';
const W = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-sigsm-')); vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); });

function fakePty(): FakePty & { emit: (d: string) => void } {
  let cb: ((d: string) => void) | null = null;
  return {
    pid: 1,
    onData: vi.fn((f: (d: string) => void) => { cb = f; }),
    onExit: vi.fn(),
    write: vi.fn(), resize: vi.fn(), kill: vi.fn(),
    // the PTY batches its output for a few ms
    emit: (d: string) => { cb?.(d); vi.advanceTimersByTime(20); },
  } as never;
}

interface Opts {
  signalEnv?: (tool: string) => Record<string, string> | null;
  noHub?: boolean;
  extraFlags?: string;
}

function setup(opts: Opts = {}) {
  const store = MetadataStore.open(join(root, 'session.db'));
  const spawned: Array<{ args: string[]; env: Record<string, string> }> = [];
  const ptys: Array<ReturnType<typeof fakePty>> = [];
  let n = 0;
  let sm!: SessionManager;
  const hub = new SignalHub({ toolOf: (tab) => sm.toolOf(tab) });
  sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager((_s, a, o) => {
      spawned.push({ args: a, env: o.env });
      const p = fakePty();
      ptys.push(p);
      return p;
    }, hooks),
    eventRoot: join(root, 'sessions'),
    now: () => 1000,
    idGen: () => `s${++n}`,
    cliFlags: () => ({ yolo: false, extraFlags: opts.extraFlags ?? '' }),
    conversations: { claudeCanName: () => true, claudeRecord: () => 'present', newId: () => V },
    ...(opts.noHub ? {} : { signalHub: hub }),
    ...(opts.signalEnv ? { signalEnv: opts.signalEnv } : {}),
  });
  const cwd = join(root, 'w');
  const send = (tab: string, cli: string, ev: string, data: unknown): void => {
    hub.acceptLine(JSON.stringify({ tab, cli, ev, t: 1, data }));
  };
  const works: Array<WorkInfo | null> = [];
  sm.onWorkState((_sid, info) => works.push(info));
  return { sm, store, hub, spawned, ptys, cwd, send, works, close: () => store.close() };
}

const make = (t: ReturnType<typeof setup>, tool: string): string =>
  t.sm.create({ tool: tool as never, cwd: t.cwd, cols: 80, rows: 24 });

describe('SessionManager — tab environment for CLI signals', () => {
  const env = (tool: string): Record<string, string> | null => (tool === 'shell' ? null : { AIE_SIGNAL_PIPE: '\\\\.\\pipe\\p', AIE_SIGNAL_CHAIN: '["x"]' });

  it('claude, codex and agy tabs get the tab id and the pipe; a shell tab gets neither', () => {
    const t = setup({ signalEnv: env });
    try {
      const a = make(t, 'claude');
      const b = make(t, 'codex');
      const c = make(t, 'agy');
      const d = make(t, 'shell');
      expect(t.spawned[0]!.env).toMatchObject({ AIE_TAB_ID: a, AIE_SIGNAL_PIPE: '\\\\.\\pipe\\p', AIE_SIGNAL_CHAIN: '["x"]' });
      expect(t.spawned[1]!.env['AIE_TAB_ID']).toBe(b);
      expect(t.spawned[2]!.env['AIE_TAB_ID']).toBe(c);
      // a shell tab: no signals asked, and what the daemon itself inherited is not passed on
      expect(t.spawned[3]!.env['AIE_SIGNAL_PIPE']).toBeUndefined();
      expect(t.spawned[3]!.env['AIE_TAB_ID']).toBeUndefined();
      expect(d).toBeTruthy();
    } finally { t.close(); }
  });

  it('a daemon started inside another tab passes none of that tab\'s pipe, chain or id on', () => {
    const keys = ['AIE_TAB_ID', 'AIE_SIGNAL_PIPE', 'AIE_SIGNAL_CHAIN', 'AIE_SIGNAL_CMD'];
    const saved = keys.map((k) => [k, process.env[k]] as const);
    for (const k of keys) process.env[k] = `inherited-${k}`;
    const t = setup({ signalEnv: (tool) => (tool === 'shell' ? null : { AIE_SIGNAL_PIPE: 'mine' }) });
    try {
      const a = make(t, 'codex');
      make(t, 'shell');
      expect(t.spawned[0]!.env).toMatchObject({ AIE_TAB_ID: a, AIE_SIGNAL_PIPE: 'mine' });
      expect(t.spawned[0]!.env['AIE_SIGNAL_CHAIN']).toBeUndefined();     // not the other tab's chain
      for (const k of keys) expect(t.spawned[1]!.env[k], k).toBeUndefined();
    } finally {
      for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      t.close();
    }
  });

  it('setting off (the setup returns null): the tab starts as ever', () => {
    const t = setup({ signalEnv: () => null });
    try {
      make(t, 'claude');
      expect(t.spawned[0]!.env['AIE_SIGNAL_PIPE']).toBeUndefined();
      expect(t.spawned[0]!.env['AIE_TAB_ID']).toBeUndefined();
    } finally { t.close(); }
  });

  it('a setup that throws does not stop the tab', () => {
    const t = setup({ signalEnv: () => { throw new Error('disk full'); } });
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      make(t, 'claude');
      expect(t.spawned).toHaveLength(1);
      expect(t.spawned[0]!.env['AIE_SIGNAL_PIPE']).toBeUndefined();
    } finally { err.mockRestore(); t.close(); }
  });
});

describe('SessionManager — conversation id from signals', () => {
  it('claude: SessionStart saves the id on the row, a /clear\'s new id replaces it', () => {
    const t = setup();
    try {
      const id = make(t, 'claude');
      expect(t.store.getSession(id)?.cliSessionId).toBe(V);       // the one --session-id gave
      let mutations = 0;
      t.sm.onMutation(() => { mutations++; });
      t.send(id, 'claude', 'SessionStart', { session_id: U, source: 'startup' });
      expect(t.store.getSession(id)?.cliSessionId).toBe(U);
      expect(mutations).toBe(1);
      t.send(id, 'claude', 'SessionStart', { session_id: U, source: 'resume' });   // same: nothing
      expect(mutations).toBe(1);
      t.send(id, 'claude', 'SessionStart', { session_id: W, source: 'clear' });
      expect(t.store.getSession(id)?.cliSessionId).toBe(W);
      expect(mutations).toBe(2);
      expect(t.sm.isSignalled(id)).toBe(true);
    } finally { t.close(); }
  });

  it('claude: only SessionStart carries it; a bad id is ignored', () => {
    const t = setup();
    try {
      const id = make(t, 'claude');
      t.send(id, 'claude', 'Stop', { session_id: U });
      t.send(id, 'claude', 'UserPromptSubmit', { session_id: U });
      expect(t.store.getSession(id)?.cliSessionId).toBe(V);
      t.send(id, 'claude', 'SessionStart', { session_id: 'not-a-uuid' });
      t.send(id, 'claude', 'SessionStart', {});
      t.send(id, 'claude', 'SessionStart', null);
      expect(t.store.getSession(id)?.cliSessionId).toBe(V);
    } finally { t.close(); }
  });

  it('codex: notify\'s thread-id is the conversation; codex\'s own title turn is not', () => {
    const t = setup();
    try {
      const id = make(t, 'codex');
      expect(t.store.getSession(id)?.cliSessionId).toBeNull();
      t.send(id, 'codex', 'notify', {
        type: 'agent-turn-complete', 'thread-id': W,
        'input-messages': ['Generate a concise, single-line task title for …'], 'last-assistant-message': '{"title":"x"}',
      });
      expect(t.store.getSession(id)?.cliSessionId).toBeNull();
      expect(t.sm.isSignalled(id)).toBe(false);
      t.send(id, 'codex', 'notify', { type: 'agent-turn-complete', 'thread-id': U, 'input-messages': ['hi'], 'last-assistant-message': 'hello' });
      expect(t.store.getSession(id)?.cliSessionId).toBe(U);
      expect(t.sm.isSignalled(id)).toBe(true);
    } finally { t.close(); }
  });

  it('agy: conversation_id (empty until the first prompt, never clears an id)', () => {
    const t = setup();
    try {
      const id = make(t, 'agy');
      t.send(id, 'agy', 'title', { agent_state: 'idle', session_id: '', conversation_id: '' });
      expect(t.store.getSession(id)?.cliSessionId).toBeNull();
      t.send(id, 'agy', 'title', { agent_state: 'working', conversation_id: U });
      expect(t.store.getSession(id)?.cliSessionId).toBe(U);
      t.send(id, 'agy', 'title', { agent_state: 'idle', conversation_id: '' });
      expect(t.store.getSession(id)?.cliSessionId).toBe(U);
    } finally { t.close(); }
  });

  it('a signal of a tab that is not there, or of another CLI than the tab\'s, changes nothing', () => {
    const t = setup();
    try {
      const id = make(t, 'claude');
      t.send('nope', 'claude', 'SessionStart', { session_id: U });
      t.send(id, 'codex', 'notify', { 'thread-id': U });
      expect(t.store.getSession(id)?.cliSessionId).toBe(V);
      expect(t.sm.isSignalled(id)).toBe(false);
    } finally { t.close(); }
  });

  it('a signal listener hears it after the work state; one that throws does not matter', () => {
    const t = setup();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const id = make(t, 'claude');
      const heard: string[] = [];
      t.sm.onSignalReceived(() => { throw new Error('x'); });
      t.sm.onSignalReceived((s) => heard.push(`${s.cli}/${s.ev}:${t.sm.isSignalled(id)}`));
      t.send(id, 'claude', 'SessionStart', { session_id: U });
      expect(heard).toEqual(['claude/SessionStart:true']);
    } finally { err.mockRestore(); t.close(); }
  });
});

describe('SessionManager — agy tabs', () => {
  it('are watched from their first signal on, and pass their context window on', () => {
    const t = setup();
    try {
      const id = make(t, 'agy');
      expect(t.sm.workInfo(id)).toBeNull();
      t.send(id, 'agy', 'title', { agent_state: 'idle', conversation_id: '' });
      expect(t.sm.workInfo(id)).toMatchObject({ state: 'idle' });
      expect(t.sm.agyContext(id)).toBeNull();
      t.send(id, 'agy', 'title', { agent_state: 'idle', context_window: { context_window_size: 1_000_000, used_percentage: 4.5 } });
      expect(t.sm.agyContext(id)).toEqual({ used: 45_000, window: 1_000_000, at: 1000 });
      // start-up numbers (size 0, 0 %) are not a reading
      t.send(id, 'agy', 'title', { agent_state: 'idle', context_window: { context_window_size: 0, used_percentage: 0 } });
      expect(t.sm.agyContext(id)).toEqual({ used: 45_000, window: 1_000_000, at: 1000 });
    } finally { t.close(); }
  });

  it('task_count of the signals is the tab\'s task count', () => {
    const t = setup();
    try {
      const id = make(t, 'agy');
      t.send(id, 'agy', 'title', { agent_state: 'idle' });
      expect(t.sm.agyTaskCount(id)).toBe(0);
      t.send(id, 'agy', 'title', { agent_state: 'working', task_count: 2 });
      expect(t.sm.agyTaskCount(id)).toBe(2);
      t.send(id, 'agy', 'title', { agent_state: 'idle' });          // omitted = none
      expect(t.sm.agyTaskCount(id)).toBe(0);
    } finally { t.close(); }
  });

  it('reopening an agy tab with a known conversation resumes it by id', () => {
    const t = setup();
    try {
      const a = make(t, 'agy');
      t.store.setCliSessionId(a, U);
      const b = t.sm.restart(a, { cols: 80, rows: 24 })!;
      const line = t.spawned.at(-1)!.args[1]!;
      expect(line).toContain(`agy --conversation ${U}`);
      expect(line).toContain('|| agy');
      expect(t.store.getSession(b)?.cliSessionId).toBe(U);
    } finally { t.close(); }
  });

  it('its own --conversation (or --continue) among the extra flags is left alone', () => {
    const t = setup({ extraFlags: '--conversation ' + W });
    try {
      const a = make(t, 'agy');
      t.store.setCliSessionId(a, U);
      t.sm.restart(a, { cols: 80, rows: 24 });
      expect(t.spawned.at(-1)!.args[1]).not.toContain(U);
      expect(t.sm.conversationOf({ tool: 'agy' as never, command: null, cliSessionId: U })).toBeNull();
    } finally { t.close(); }
  });

  it('conversationOf knows agy rows with an id (the rest rule needs one)', () => {
    const t = setup();
    try {
      expect(t.sm.conversationOf({ tool: 'agy' as never, command: null, cliSessionId: U })).toBe(U);
      expect(t.sm.conversationOf({ tool: 'agy' as never, command: null, cliSessionId: 'junk' })).toBeNull();
      expect(t.sm.conversationOf({ tool: 'agy' as never, command: 'agy-dev', cliSessionId: U })).toBeNull();
    } finally { t.close(); }
  });
});

describe('SessionManager — signals end with the CLI', () => {
  it('a tab that went back to cmd is judged by its screen again', () => {
    const t = setup();
    try {
      const id = make(t, 'claude');
      t.ptys[0]!.emit('\x1b]0;\u2733 Claude Code\x07\x1b[?2004h');      // the CLI is up
      t.send(id, 'claude', 'SessionStart', { session_id: U });
      expect(t.sm.isSignalled(id)).toBe(true);
      expect(t.hub.seen(id)).toBe(true);
      t.ptys[0]!.emit('output while it runs');
      expect(t.sm.isSignalled(id)).toBe(true);
      t.ptys[0]!.emit('\x1b[?2004l\x1b]0;C:\\WINDOWS\\system32\\cmd.exe\x07');   // back at cmd
      expect(t.sm.isSignalled(id)).toBe(false);
      expect(t.hub.seen(id)).toBe(false);
      // a CLI started by hand in this tab has no signals: another SessionStart is still taken
      // as a new tab's would, but the screen is what judges its work until one comes
      t.send(id, 'claude', 'SessionStart', { session_id: W });
      expect(t.store.getSession(id)?.cliSessionId).toBe(W);
    } finally { t.close(); }
  });

  it('closing the tab forgets its mark', () => {
    const t = setup();
    try {
      const id = make(t, 'claude');
      t.send(id, 'claude', 'SessionStart', { session_id: U });
      expect(t.hub.seen(id)).toBe(true);
      t.sm.kill(id);
      expect(t.hub.seen(id)).toBe(false);
      expect(t.sm.isSignalled(id)).toBe(false);
    } finally { t.close(); }
  });

  it('no hub: no signals, the tab works as ever', () => {
    const t = setup({ noHub: true });
    try {
      const id = make(t, 'claude');
      expect(t.sm.isSignalled(id)).toBe(false);
      expect(t.sm.toolOf(id)).toBe('claude');
      expect(t.sm.toolOf('nope')).toBeNull();
    } finally { t.close(); }
  });
});
