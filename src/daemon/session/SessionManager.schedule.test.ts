/** SessionManager parts that serve tab schedules
 *  (docs/superpowers/specs/2026-12-07-tab-schedule-design.md). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../store/MetadataStore.js';
import { PtyManager, type FakePty } from './PtyManager.js';
import { SessionManager } from './SessionManager.js';

const U = '11111111-2222-4333-8444-555555555555';
const E = '\x1b';
const title = (s: string) => `${E}]0;${s}\x07`;
const REST = title('✳ 작업');
const WORK = title('◐ 작업');
const CMD = title('C:\\Windows\\System32\\cmd.exe');
const PASTE_ON = `${E}[?2004h`;
const PASTE_OFF = `${E}[?2004l`;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ai-explorer-sm-sched-'));
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

interface Spawned { pty: FakePty; env: Record<string, string>; data: (d: string) => void }

function harness(opts: {
  failSpawnAt?: number; requestDir?: boolean;
  /** The tab's job members (else no Job Object) and the process names. */
  job?: { pids: number[] }; names?: Map<number, string>;
} = {}) {
  const store = MetadataStore.open(join(root, 'session.db'));
  const spawned: Spawned[] = [];
  let n = 0;
  let calls = 0;
  const { job, names } = opts;
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager((_s, _a, o) => {
      calls++;
      if (opts.failSpawnAt === calls) throw new Error('spawn failed');
      const pty: FakePty = { pid: 100 + calls, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() };
      const entry: Spawned = {
        pty, env: o.env,
        data: (d) => {
          const cb = (pty.onData as unknown as { mock: { calls: [(x: string) => void][] } }).mock.calls[0]?.[0];
          cb?.(d);
          vi.advanceTimersByTime(20); // PtyManager batches output
        },
      };
      spawned.push(entry);
      return pty;
    }, hooks, () => (job ? { assign: () => true, memberPids: () => job.pids, killConsoleMembers: () => 0, close: () => {} } : null)),
    eventRoot: join(root, 'sessions'),
    now: () => Date.now(),
    idGen: () => `s${++n}`,
    conversations: { claudeCanName: () => true, claudeRecord: () => 'present', newId: () => U },
    ...(names ? { processNames: (pids: readonly number[]) => new Map(pids.filter((p) => names.has(p)).map((p) => [p, names.get(p)!])) } : {}),
    ...(opts.requestDir === false ? {} : { tabRequestDir: join(root, 'tab-requests') }),
  });
  const written = (i: number) => (spawned[i]!.pty.write as unknown as { mock: { calls: [string][] } }).mock.calls.map((c) => c[0]);
  return { sm, store, spawned, written, close: () => store.close() };
}

/** A claude tab that has started and rests (title ✳, paste mode on). */
function restingClaude(h: ReturnType<typeof harness>) {
  const id = h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24, paneId: 'p1', tabLabel: 't' });
  const i = h.spawned.length - 1;
  h.spawned[i]!.data(title('C:\\Windows\\System32\\cmd.exe - claude') + PASTE_ON + REST);
  return { id, i };
}

describe('tab environment for the skill', () => {
  it('claude and codex tabs get AIE_TAB_ID, AIE_TAB_NONCE, AIE_REQUEST_DIR; shells do not; PATH stays', () => {
    const h = harness();
    const a = h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
    h.sm.create({ tool: 'codex', cwd: join(root, 'w'), cols: 80, rows: 24 });
    h.sm.create({ tool: 'shell', cwd: join(root, 'w'), cols: 80, rows: 24 });
    const [c, x, s] = h.spawned;
    expect(c!.env['AIE_TAB_ID']).toBe(a);
    expect(c!.env['AIE_TAB_NONCE']).toMatch(/^[0-9a-f]{32}$/);
    expect(c!.env['AIE_REQUEST_DIR']).toBe(join(root, 'tab-requests'));
    expect(x!.env['AIE_TAB_NONCE']).not.toBe(c!.env['AIE_TAB_NONCE']);
    expect(s!.env['AIE_TAB_ID']).toBeUndefined();
    expect(c!.env['PATH'] ?? c!.env['Path']).toBeTruthy();
    expect(h.sm.tabNonceMatches(a, c!.env['AIE_TAB_NONCE']!)).toBe(true);
    expect(h.sm.tabNonceMatches(a, 'x'.repeat(32))).toBe(false);
    expect(h.sm.tabNonceMatches(a, '')).toBe(false);
    h.sm.kill(a);
    expect(h.sm.tabNonceMatches(a, c!.env['AIE_TAB_NONCE']!)).toBe(false);
    h.close();
  });

  it('no request folder: no variables', () => {
    const h = harness({ requestDir: false });
    h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
    expect(h.spawned[0]!.env['AIE_TAB_ID']).toBeUndefined();
    h.close();
  });

  describe('a daemon started inside another tab', () => {
    const KEYS = ['AIE_TAB_ID', 'AIE_TAB_NONCE', 'AIE_REQUEST_DIR'] as const;
    let saved: Array<readonly [string, string | undefined]> = [];
    beforeEach(() => {
      saved = KEYS.map((k) => [k, process.env[k]] as const);
      for (const k of KEYS) process.env[k] = `inherited-${k}`;
    });
    afterEach(() => {
      for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    });
    const tabKeys = (env: Record<string, string>) => Object.keys(env).filter((k) => KEYS.includes(k.toUpperCase() as typeof KEYS[number]));

    it('passes none of that tab’s variables on: a shell gets none, a claude tab only its own', () => {
      const h = harness();
      const a = h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
      h.sm.create({ tool: 'shell', cwd: join(root, 'w'), cols: 80, rows: 24 });
      const [c, s] = h.spawned;
      expect(c!.env['AIE_TAB_ID']).toBe(a);
      expect(c!.env['AIE_TAB_NONCE']).toMatch(/^[0-9a-f]{32}$/);
      expect(c!.env['AIE_REQUEST_DIR']).toBe(join(root, 'tab-requests'));
      expect(tabKeys(s!.env)).toEqual([]);
      h.close();
    });

    it('without a request folder a claude tab gets none either', () => {
      const h = harness({ requestDir: false });
      h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
      expect(tabKeys(h.spawned[0]!.env)).toEqual([]);
      h.close();
    });
  });

  it('a failed start leaves no nonce behind', () => {
    const h = harness({ failSpawnAt: 1 });
    expect(() => h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 })).toThrow();
    expect(h.sm.tabNonceMatches('s1', 'anything')).toBe(false);
    h.close();
  });
});

describe('the user’s keys', () => {
  it('typing makes a draft, Enter clears it; replies, focus and mouse are not keys', () => {
    const h = harness();
    const { id } = restingClaude(h);
    expect(h.sm.lastKeyedAt(id)).toBeNull();
    h.sm.write(id, 'abc');
    expect(h.sm.hasDraft(id)).toBe(true);
    expect(h.sm.lastKeyedAt(id)).toBe(Date.now());
    expect(h.sm.inputGeneration(id)).toBe(1);
    h.sm.write(id, '\r');
    expect(h.sm.hasDraft(id)).toBe(false);
    vi.advanceTimersByTime(1000);
    const keyed = h.sm.lastKeyedAt(id);
    for (const d of [`${E}[?1;2c`, `${E}[I`, `${E}[O`, `${E}[<0;3;4M`]) h.sm.write(id, d);
    expect(h.sm.lastKeyedAt(id)).toBe(keyed);
    expect(h.sm.inputGeneration(id)).toBe(2);
    expect(h.sm.hasDraft(id)).toBe(false);
    // 유휴 탭 자동 종료 keeps its own "last typed" as before (terminal replies count there).
    expect(h.sm.lastTypedAt(id)).toBe(Date.now());
    h.close();
  });

  it('tells onUserKey of the user’s keys only (확인 후 drops the offer to close)', () => {
    const h = harness();
    const { id } = restingClaude(h);
    const told: string[] = [];
    const off = h.sm.onUserKey((sid) => told.push(sid));
    for (const d of [`${E}[?1;2c`, `${E}[I`, `${E}[O`, `${E}[<0;3;4M`]) h.sm.write(id, d);
    expect(told).toEqual([]);
    h.sm.write(id, 'a');
    expect(told).toEqual([id]);
    off();
    h.sm.write(id, 'b');
    expect(told).toEqual([id]);
    h.close();
  });

  // 2026-12-08: typed, then erased with Backspace — the evening schedule
  // waited on "a draft" in an empty composer.
  it('text erased with Backspace is no draft; after a click it is still one', () => {
    const h = harness();
    const { id } = restingClaude(h);
    for (const c of '한글 ok') h.sm.write(id, c);
    for (let k = 0; k < 4; k++) h.sm.write(id, '\x7f');
    expect(h.sm.hasDraft(id)).toBe(true);
    for (let k = 0; k < 3; k++) h.sm.write(id, '\x7f');
    expect(h.sm.hasDraft(id)).toBe(false);
    // A click may have moved the cursor: the same Backspaces prove nothing.
    h.sm.write(id, 'abc');
    h.sm.write(id, `${E}[<0;3;4M`);
    h.sm.write(id, `${E}[<0;3;4m`);
    for (let k = 0; k < 3; k++) h.sm.write(id, '\x7f');
    expect(h.sm.hasDraft(id)).toBe(true);
    h.sm.write(id, '\r');
    expect(h.sm.hasDraft(id)).toBe(false);
    h.close();
  });

  it('work starting clears the draft (a key answered a question)', () => {
    const h = harness();
    const { id, i } = restingClaude(h);
    h.sm.write(id, 'y');
    expect(h.sm.hasDraft(id)).toBe(true);
    h.spawned[i]!.data(WORK);
    expect(h.sm.hasDraft(id)).toBe(false);
    h.close();
  });

  // 2026-12-11: a Tab pressed while claude worked held the evening schedule
  // all night on an empty composer.
  it('a Tab while claude works is no draft; at rest it may take a suggestion', () => {
    const h = harness();
    const { id, i } = restingClaude(h);
    h.spawned[i]!.data(WORK);
    h.sm.write(id, '\t');
    expect(h.sm.hasDraft(id)).toBe(false);

    const rest = restingClaude(h);
    h.sm.write(rest.id, '\t');
    expect(h.sm.hasDraft(rest.id)).toBe(true);
    h.close();
  });
});

describe('draftSince (how long a draft has sat untouched)', () => {
  it('the last key while there is a draft; null without one', () => {
    const h = harness();
    const { id } = restingClaude(h);
    expect(h.sm.draftSince(id)).toBeNull();
    h.sm.write(id, 'ab');
    const first = Date.now();
    expect(h.sm.draftSince(id)).toBe(first);
    vi.advanceTimersByTime(60_000);
    h.sm.write(id, 'c');
    expect(h.sm.draftSince(id)).toBe(first + 60_000);
    // A click on a draft makes its size unknown: that change dates it too.
    vi.advanceTimersByTime(60_000);
    h.sm.write(id, `${E}[<0;3;4M`);
    expect(h.sm.draftSince(id)).toBe(first + 120_000);
    // A click with nothing changed (still unknown) does not.
    vi.advanceTimersByTime(60_000);
    h.sm.write(id, `${E}[<0;3;4M`);
    expect(h.sm.draftSince(id)).toBe(first + 120_000);
    h.sm.write(id, '\r');
    expect(h.sm.draftSince(id)).toBeNull();
    h.close();
  });
});

describe('cliState and readyForInput', () => {
  it('starting → up → gone only with cmd title AND paste mode off', () => {
    const h = harness();
    const id = h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
    const p = h.spawned[0]!;
    expect(h.sm.cliState(id)).toBe('starting');
    p.data(title('C:\\Windows\\System32\\cmd.exe - claude') + PASTE_ON);
    expect(h.sm.cliState(id)).toBe('starting');
    p.data(REST);
    expect(h.sm.cliState(id)).toBe('up');
    p.data(CMD); // a child's title, the CLI still has paste mode on
    expect(h.sm.cliState(id)).toBe('up');
    p.data(REST);
    p.data(PASTE_OFF.slice(0, 4));
    p.data(PASTE_OFF.slice(4) + CMD);
    expect(h.sm.cliState(id)).toBe('gone');
    expect(h.sm.cliState('nope')).toBeNull();
    h.close();
  });

  it('ready: resting title, 3 s since start, 3 s quiet, claude paste mode on', () => {
    const h = harness();
    const id = h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
    const p = h.spawned[0]!;
    p.data(REST);
    vi.advanceTimersByTime(3500);
    expect(h.sm.readyForInput(id, Date.now())).toBe(false); // no paste mode yet
    p.data(PASTE_ON);
    expect(h.sm.readyForInput(id, Date.now())).toBe(false); // output just now
    vi.advanceTimersByTime(3000);
    expect(h.sm.readyForInput(id, Date.now())).toBe(true);
    p.data(WORK);
    vi.advanceTimersByTime(3000);
    expect(h.sm.readyForInput(id, Date.now())).toBe(false);
    h.close();
  });

  it('codex: its own title and paste mode — a title some other program set after codex exited is not codex resting', () => {
    const h = harness();
    const id = h.sm.create({ tool: 'codex', cwd: join(root, 'w'), cols: 80, rows: 24 });
    const p = h.spawned[0]!;
    p.data(title('project'));
    vi.advanceTimersByTime(3100);
    expect(h.sm.readyForInput(id, Date.now())).toBe(false);
    p.data(PASTE_ON);
    vi.advanceTimersByTime(3100);
    expect(h.sm.readyForInput(id, Date.now())).toBe(true);
    p.data(PASTE_OFF + CMD + title('npm run dev'));
    vi.advanceTimersByTime(3100);
    expect(h.sm.readyForInput(id, Date.now())).toBe(false);
    h.close();
  });
});

describe('shellUsers (a CLI that exited: what else runs in the tab)', () => {
  const NAMES = new Map([[101, 'cmd.exe'], [7, 'conhost.exe'], [8, 'OpenConsole.exe'], [9, 'node.exe'], [10, 'cmd.exe'], [11, 'codex-code-mode-host.exe']]);

  it('the shell alone (console hosts and CLI helpers left out): []; anything else by name', () => {
    const job = { pids: [101, 7, 8, 11] };
    const h = harness({ job, names: NAMES });
    const { id } = restingClaude(h);
    expect(h.sm.shellUsers(id)).toEqual([]);
    job.pids = [101, 7, 10, 9, 55];
    expect(h.sm.shellUsers(id)).toEqual(['cmd.exe', 'node.exe']); // a batch file's cmd counts; 55 ended
    h.close();
  });

  it("can't tell without a Job Object: null (treated as in use)", () => {
    const h = harness();
    const { id } = restingClaude(h);
    expect(h.sm.shellUsers(id)).toBeNull();
    expect(h.sm.shellUsers('nope')).toBeNull();
    h.close();
  });
});

describe('background marks: what the CLI left running, agy footer', () => {
  it('extraProcessList: pids and names the tab got after it first worked, helpers left out', () => {
    const names = new Map([[101, 'cmd.exe'], [7, 'conhost.exe'], [20, 'claude.exe'], [30, 'bash.exe'], [31, 'node.exe']]);
    const job = { pids: [101, 7, 20] };
    const h = harness({ job, names });
    const { id, i } = restingClaude(h);
    expect(h.sm.extraProcessList(id)).toBeNull(); // never worked: no baseline
    h.spawned[i]!.data(WORK);
    job.pids = [101, 7, 20, 30, 31];
    expect(h.sm.extraProcessList(id)).toEqual([{ pid: 30, name: 'bash.exe' }, { pid: 31, name: 'node.exe' }]);
    expect(h.sm.extraProcesses(id)).toEqual(['bash.exe', 'node.exe']);
    h.close();
  });

  it('agy tabs: the footer task count; only agy tabs are read; forgotten when the tab ends', () => {
    const h = harness();
    const id = h.sm.create({ tool: 'agy' as never, cwd: join(root, 'w'), cols: 80, rows: 24, paneId: 'p1' });
    const claude = restingClaude(h);
    const footer = (n: number) => `auto${E}[0m · Gemini 3 Pro · medium · ${n} task(s) · /tasks${E}[?25l`;
    expect(h.sm.agyTaskCount(id)).toBe(0);
    h.spawned[0]!.data(footer(1));
    expect(h.sm.agyTaskCount(id)).toBe(1);
    h.spawned[claude.i]!.data(footer(3));
    expect(h.sm.agyTaskCount(claude.id)).toBe(0);
    h.sm.kill(id);
    expect(h.sm.agyTaskCount(id)).toBe(0);
    h.close();
  });
});

describe('deliverPrompt', () => {
  const ready = (h: ReturnType<typeof harness>) => {
    const r = restingClaude(h);
    vi.advanceTimersByTime(4000);
    return r;
  };

  it('pastes, waits for the echo to settle, then presses Enter', async () => {
    const h = harness();
    const { id, i } = ready(h);
    const before = h.written(i).length;
    const done = h.sm.deliverPrompt(id, `${E}[200~야간 시험${E}[201~`);
    expect(h.written(i).slice(before)).toEqual([`${E}[200~야간 시험${E}[201~`]);
    await vi.advanceTimersByTimeAsync(300);
    h.spawned[i]!.data('echo…'); // the CLI draws the paste
    await vi.advanceTimersByTimeAsync(300);
    expect(h.written(i).slice(before)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(600);
    expect(await done).toBe('sent');
    expect(h.written(i).slice(before)).toEqual([`${E}[200~야간 시험${E}[201~`, '\r']);
    expect(h.sm.lastKeyedAt(id)).toBeNull();
    expect(h.sm.inputGeneration(id)).toBe(0);
    h.close();
  });

  it('no Enter when the user typed meanwhile', async () => {
    const h = harness();
    const { id, i } = ready(h);
    const done = h.sm.deliverPrompt(id, 'p');
    await vi.advanceTimersByTimeAsync(100);
    h.sm.write(id, 'x');
    await vi.advanceTimersByTimeAsync(2000);
    expect(await done).toBe('interrupted');
    expect(h.written(i)).not.toContain('\r');
    h.close();
  });

  it('a click (focus report) meanwhile does not stop it', async () => {
    const h = harness();
    const { id } = ready(h);
    const done = h.sm.deliverPrompt(id, 'p');
    await vi.advanceTimersByTimeAsync(100);
    h.sm.write(id, `${E}[I`);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await done).toBe('sent');
    h.close();
  });

  it('the tab ending meanwhile: no-pty, timers gone', async () => {
    const h = harness();
    const { id } = ready(h);
    const done = h.sm.deliverPrompt(id, 'p');
    h.sm.kill(id);
    expect(await done).toBe('no-pty');
    expect(vi.getTimerCount()).toBe(0);
    h.close();
  });

  it('the CLI exiting meanwhile: cli-gone', async () => {
    const h = harness();
    const { id, i } = ready(h);
    const done = h.sm.deliverPrompt(id, 'p');
    h.spawned[i]!.data(PASTE_OFF + CMD);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await done).toBe('cli-gone');
    expect(h.written(i)).not.toContain('\r');
    h.close();
  });

  it('output that never settles: slow-echo, no Enter', async () => {
    const h = harness();
    const { id, i } = ready(h);
    const done = h.sm.deliverPrompt(id, 'p');
    for (let t = 0; t < 32_000; t += 300) {
      h.spawned[i]!.data('.');
      await vi.advanceTimersByTimeAsync(280);
    }
    expect(await done).toBe('slow-echo');
    expect(h.written(i)).not.toContain('\r');
    h.close();
  });

  it('a tab that is not running: no-pty', async () => {
    const h = harness();
    expect(await h.sm.deliverPrompt('nope', 'p')).toBe('no-pty');
    h.close();
  });

  it('the paste counts as a draft until Enter goes', async () => {
    const h = harness();
    const { id } = ready(h);
    const done = h.sm.deliverPrompt(id, 'p');
    expect(h.sm.hasDraft(id)).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await done).toBe('sent');
    expect(h.sm.hasDraft(id)).toBe(false);
    h.close();
  });

  it('the Enter counts as typing for 유휴 탭 자동 종료, until the CLI shows it working', async () => {
    const h = harness();
    const { id } = ready(h);
    const start = Date.now();
    const done = h.sm.deliverPrompt(id, 'p');
    expect(h.sm.lastTypedAt(id)).toBeNull(); // the paste itself is not typing
    await vi.advanceTimersByTimeAsync(2000);
    expect(await done).toBe('sent');
    // The prompt went in but the title may still say done: not closed now.
    const typed = h.sm.lastTypedAt(id);
    expect(typed).not.toBeNull();
    expect(typed!).toBeGreaterThan(start);
    h.close();
  });

  it('left without Enter (slow echo): still a draft, so the next run does not paste on top', async () => {
    const h = harness();
    const { id, i } = ready(h);
    const done = h.sm.deliverPrompt(id, 'p');
    for (let t = 0; t < 32_000; t += 300) {
      h.spawned[i]!.data('.');
      await vi.advanceTimersByTimeAsync(280);
    }
    expect(await done).toBe('slow-echo');
    expect(h.sm.hasDraft(id)).toBe(true);
    h.sm.write(id, '\r'); // the user sends it
    expect(h.sm.hasDraft(id)).toBe(false);
    h.close();
  });

  it('work or a question starting while the paste settles: no Enter (it could answer a permission prompt)', async () => {
    const h = harness();
    const { id, i } = ready(h);
    const pastedAt = Date.now();
    const done = h.sm.deliverPrompt(id, 'p');
    await vi.advanceTimersByTimeAsync(100);
    h.spawned[i]!.data(WORK); // claude went back to work by itself
    await vi.advanceTimersByTimeAsync(2000);
    expect(await done).toBe('busy');
    expect(h.written(i)).not.toContain('\r');
    expect(h.sm.hasDraft(id)).toBe(true); // the paste still waits in the composer
    // Dated by the paste left there (no key of the user's to date it): not stale at once.
    expect(h.sm.draftSince(id)).toBeGreaterThan(pastedAt);
    expect(h.sm.draftSince(id)).toBeLessThanOrEqual(Date.now());
    h.close();
  });

  it('a work run that already stopped but is still settling also holds Enter back', async () => {
    const h = harness();
    const { id, i } = ready(h);
    const done = h.sm.deliverPrompt(id, 'p');
    h.spawned[i]!.data(WORK);
    await vi.advanceTimersByTimeAsync(100);
    h.spawned[i]!.data(REST); // spinner gone, but the stop settles for 2 s
    await vi.advanceTimersByTimeAsync(600);
    expect(await done).toBe('busy');
    h.close();
  });

  it('no longer wanted (the schedule was removed meanwhile): cancelled, no Enter', async () => {
    const h = harness();
    const { id, i } = ready(h);
    const done = h.sm.deliverPrompt(id, 'p', () => false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await done).toBe('cancelled');
    expect(h.written(i)).not.toContain('\r');
    h.close();
  });
});

describe('replacing a tab', () => {
  function events(h: ReturnType<typeof harness>) {
    const log: string[] = [];
    h.sm.onReplaced((o, n, origin) => log.push(`replaced ${o}->${n} ${origin}`));
    h.sm.onMutation(() => log.push('changed'));
    return log;
  }

  it('acceptRestore: replaced first, then one sessions-changed; pane follows; second call gets the same tab', () => {
    const h = harness();
    const a = h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24, paneId: 'p1' });
    h.store.upsertPane({ paneId: 'p1', tool: 'claude', activeSessionId: a });
    h.sm.suspend(a);
    const log = events(h);
    const b = h.sm.acceptRestore(a, { cols: 80, rows: 24 }, 'schedule');
    expect(b).not.toBeNull();
    expect(log).toEqual([`replaced ${a}->${b} schedule`, 'changed']);
    expect(h.store.getPane('p1')?.activeSessionId).toBe(b);
    expect(h.sm.acceptRestore(a, { cols: 80, rows: 24 })).toBe(b);
    expect(h.spawned).toHaveLength(2);
    h.close();
  });

  it('restart: same order, default origin client', () => {
    const h = harness();
    const a = h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
    const log = events(h);
    const b = h.sm.restart(a, { cols: 80, rows: 24 });
    expect(log).toEqual([`replaced ${a}->${b} client`, 'changed']);
    expect(h.sm.restart(a, { cols: 80, rows: 24 })).toBe(b);
    h.close();
  });

  it('a schedule restarting a live, resting CLI over a draft: same conversation, old PTY ended, an empty composer', () => {
    const h = harness();
    const { id: a, i } = restingClaude(h);
    h.sm.write(a, 'half a prompt');
    expect(h.sm.hasDraft(a)).toBe(true);
    const b = h.sm.restart(a, { cols: 80, rows: 24 }, 'schedule');
    expect(b).not.toBeNull();
    expect(h.spawned[i]!.pty.kill).toHaveBeenCalled();
    expect(h.store.getSession(b!)?.cliSessionId).toBe(h.store.getSession(a)?.cliSessionId ?? U);
    expect(h.sm.hasDraft(b!)).toBe(false);
    expect(h.sm.draftSince(b!)).toBeNull();
    h.close();
  });

  it('a replacement that ended is not handed out again', () => {
    const h = harness();
    const a = h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
    h.sm.suspend(a);
    const b = h.sm.acceptRestore(a, { cols: 80, rows: 24 })!;
    h.sm.kill(b);
    expect(h.sm.acceptRestore(a, { cols: 80, rows: 24 })).toBeNull();
    h.close();
  });

  it('a start that throws inside restart does not leave sessions-changed held', () => {
    const h = harness({ failSpawnAt: 2 });
    const a = h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
    const log = events(h);
    expect(() => h.sm.restart(a, { cols: 80, rows: 24 })).toThrow();
    expect(log).toEqual(['changed']); // the old tab became a placeholder
    h.sm.rename(a, 'x');
    expect(log).toEqual(['changed', 'changed']);
    h.close();
  });

  it('reopenExited: a closed-for-good claude tab with a known conversation', () => {
    const h = harness();
    const a = h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24, paneId: 'p1', tabLabel: '야간' });
    expect(h.store.getSession(a)?.cliSessionId).toBe(U);
    const later = h.sm.create({ tool: 'shell', cwd: join(root, 'w'), cols: 80, rows: 24, paneId: 'p1', tabLabel: '뒤' });
    h.sm.setPinned(a, true);
    h.sm.kill(a);
    const log = events(h);
    const b = h.sm.reopenExited(a, { cols: 120, rows: 30 });
    expect(b).not.toBeNull();
    expect(log).toEqual([`replaced ${a}->${b} schedule`, 'changed']);
    const row = h.store.getSession(b!)!;
    expect(row).toMatchObject({ tool: 'claude', tabLabel: '야간', paneId: 'p1', cliSessionId: U, status: 'running', groupId: null });
    expect(row.pinnedAt).not.toBeNull();
    // Like a new tab (the client appends it too): after the tabs still open.
    expect(row.tabOrder).toBeGreaterThan(h.store.getSession(later)!.tabOrder!);
    expect(h.sm.reopenExited(a, { cols: 120, rows: 30 })).toBe(b);
    h.close();
  });

  it('reopenExited refuses running, shell and id-less rows', () => {
    const h = harness();
    const run = h.sm.create({ tool: 'claude', cwd: join(root, 'w'), cols: 80, rows: 24 });
    expect(h.sm.reopenExited(run, { cols: 80, rows: 24 })).toBeNull();
    const sh = h.sm.create({ tool: 'shell', cwd: join(root, 'w'), cols: 80, rows: 24 });
    h.sm.kill(sh);
    expect(h.sm.reopenExited(sh, { cols: 80, rows: 24 })).toBeNull();
    expect(h.sm.reopenExited('nope', { cols: 80, rows: 24 })).toBeNull();
    h.close();
  });
});
