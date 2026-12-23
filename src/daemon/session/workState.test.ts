import { describe, expect, it } from 'vitest';
import { WorkStateTracker, isSpinnerTitle, LATE_INPUT_MS, SETTLE_MS, type WorkInfo } from './workState.js';

/** Manual clock + timers so settle windows run deterministically. */
function harness() {
  let now = 1_000_000;
  const timers: { at: number; fn: () => void; id: number }[] = [];
  let nextId = 1;
  const tr = new WorkStateTracker({
    now: () => now,
    setTimer: (fn, ms) => { const id = nextId++; timers.push({ at: now + ms, fn, id }); return id; },
    clearTimer: (h) => { const i = timers.findIndex((t) => t.id === h); if (i >= 0) timers.splice(i, 1); },
  });
  const events: Array<[string, WorkInfo | null]> = [];
  tr.onChange((sid, info) => events.push([sid, info]));
  const advance = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers[0];
      if (!t || t.at > end) break;
      timers.shift();
      now = t.at;
      t.fn();
    }
    now = end;
  };
  return { tr, events, advance, at: () => now };
}

const title = (s: string): string => `\x1b]0;${s}\x07`;
const CLAUDE_WORK_A = title('◐ 작업 이름');
const CLAUDE_WORK_B = title('◑ 작업 이름');
const CLAUDE_REST = title('✳ 작업 이름');
const CODEX_WORK = title('⠋ project');
const CODEX_REST = title('project');

describe('isSpinnerTitle', () => {
  it('knows claude and codex spinners', () => {
    expect(isSpinnerTitle('◐ x')).toBe(true);
    expect(isSpinnerTitle('◑ x')).toBe(true);
    expect(isSpinnerTitle('⠹ x')).toBe(true);
    expect(isSpinnerTitle('✳ x')).toBe(false);
    expect(isSpinnerTitle('Claude Code')).toBe(false);
    expect(isSpinnerTitle('')).toBe(false);
  });
});

describe('WorkStateTracker', () => {
  it('goes working → done after a run, with its length', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_REST);
    expect(h.tr.get('s')?.state).toBe('idle');
    h.tr.note('s', CLAUDE_WORK_A);
    expect(h.tr.get('s')?.state).toBe('working');
    const start = h.at();
    for (let i = 0; i < 10; i++) { h.advance(1000); h.tr.note('s', i % 2 ? CLAUDE_WORK_A : CLAUDE_WORK_B); }
    h.advance(1000);
    const stop = h.at();
    h.tr.note('s', CLAUDE_REST);
    expect(h.tr.get('s')?.state).toBe('working'); // still settling
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toEqual({ state: 'done', since: stop, runMs: stop - start });
    expect(h.events.map(([, i]) => i?.state)).toEqual(['idle', 'working', 'done']);
  });

  it('treats a spinner back within the settle window as the same run', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(5000);
    h.tr.note('s', CLAUDE_REST);
    h.advance(1500);
    h.tr.note('s', CLAUDE_WORK_B);
    h.advance(5000);
    expect(h.tr.get('s')?.state).toBe('working');
    h.tr.note('s', CLAUDE_REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
    expect(h.tr.get('s')?.runMs).toBe(11_500);
    expect(h.events.map(([, i]) => i?.state)).toEqual(['idle', 'working', 'done']);
  });

  it('does not count a short blink (codex start-up) as work', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CODEX_WORK);
    h.advance(800);
    h.tr.note('s', CODEX_REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('idle');
  });

  it('reads codex braille spinners', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CODEX_REST);
    h.tr.note('s', CODEX_WORK);
    for (let i = 0; i < 50; i++) { h.advance(100); h.tr.note('s', title(`${'⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[i % 10]} project`)); }
    h.tr.note('s', CODEX_REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
  });

  it('joins a title split across chunks', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', 'text\x1b]0;◐ wo');
    h.tr.note('s', 'rk\x07more');
    expect(h.tr.get('s')?.state).toBe('working');
    h.advance(4000);
    h.tr.note('s', 'x\x1b');
    h.tr.note('s', ']0;✳ work\x1b\\');
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
  });

  it('drops an unterminated sequence that grows too long', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', '\x1b]0;' + 'x'.repeat(5000));
    h.tr.note('s', '\x07' + CLAUDE_WORK_A);
    expect(h.tr.get('s')?.state).toBe('working');
  });

  it('marks a stop with a permission prompt as input', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(6000);
    h.tr.note('s', CLAUDE_REST + '\x1b[2;3HDo\x1b[1Cyou want to proceed?\r\n ❯ 1. Yes');
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('input');
  });

  it('marks a question dialog as input', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(6000);
    h.tr.note('s', CLAUDE_REST);
    h.advance(500);
    h.tr.note('s', '\x1b[30;1HEnter to select · ↑/↓ to navigate · Esc to cancel');
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('input');
  });

  it('turns done into input when the prompt is drawn a little later', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(6000);
    h.tr.note('s', CLAUDE_REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
    h.advance(3000);
    h.tr.note('s', 'Do you want to make this edit to a.ts?');
    expect(h.tr.get('s')?.state).toBe('input');
  });

  it('ignores a prompt line from long before the stop', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.tr.note('s', 'Do you want to proceed?');
    h.advance(30_000);
    h.tr.note('s', CLAUDE_REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
  });

  it('notes background shells claude left running', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(6000);
    h.tr.note('s', CLAUDE_REST + '✻ Baked for 6s · done 오후 3:12 · 2 shells still running');
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toMatchObject({ state: 'done', background: 2 });
  });

  it('notes background agents claude still waits for, apart from shells, until it works again', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(6000);
    // Drawn with cursor moves between the words, as in the session logs.
    h.tr.note('s', '\x1b[2C1 background\x1b[1Cagent to finish');
    h.tr.note('s', CLAUDE_REST);
    h.advance(SETTLE_MS);
    const done = h.tr.get('s');
    expect(done).toMatchObject({ state: 'done', agents: 1 });
    expect(done?.background).toBeUndefined();
    h.tr.note('s', CLAUDE_WORK_B);
    expect(h.tr.get('s')).toEqual({ state: 'working', since: h.at() });
    // A later stop without the line has none.
    h.advance(6000);
    h.tr.note('s', CLAUDE_REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.agents).toBeUndefined();
  });

  it('a prompt drawn after the stop drops the agent count with the shells', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(6000);
    h.tr.note('s', CLAUDE_REST + '2 background agents to finish · 1 shell still running');
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toMatchObject({ state: 'done', agents: 2, background: 1 });
    h.advance(1000);
    h.tr.note('s', 'Do you want to proceed?');
    const info = h.tr.get('s');
    expect(info?.state).toBe('input');
    expect(info?.agents).toBeUndefined();
    expect(info?.background).toBeUndefined();
  });

  it('a cue split right after one already read is still read whole', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(6000);
    h.tr.note('s', CLAUDE_REST + '1 background agent to finish · Do you want to pro');
    h.advance(10);
    h.tr.note('s', 'ceed?');
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('input');

    const g = harness();
    g.tr.track('s');
    g.tr.note('s', CLAUDE_WORK_A);
    g.advance(6000);
    g.tr.note('s', CLAUDE_REST + '✻ Baked for 6s · 1 shell still running · 2 background ag');
    g.advance(10);
    g.tr.note('s', 'ents to finish');
    g.advance(SETTLE_MS);
    expect(g.tr.get('s')).toMatchObject({ state: 'done', background: 1, agents: 2 });
  });

  it('codex: the agents line is not its own, so it is not read', () => {
    const h = harness();
    h.tr.track('s', 'codex');
    h.tr.note('s', CODEX_WORK);
    h.advance(6000);
    h.tr.note('s', '3 background agents to finish' + CODEX_REST);
    h.advance(SETTLE_MS);
    const info = h.tr.get('s');
    expect(info?.state).toBe('done');
    expect(info?.agents).toBeUndefined();
  });

  it('agents still running after a reply too short to count are kept on idle', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(1000);
    h.tr.note('s', CLAUDE_REST + '1 background agent to finish');
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toMatchObject({ state: 'idle', runMs: 1000, agents: 1 });
  });

  it('the agents line drawn just after the stop was settled still counts, without a second done', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(6000);
    h.tr.note('s', CLAUDE_REST);
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.agents).toBeUndefined();
    const told = h.events.length;
    h.advance(1000);
    h.tr.note('s', '2 background agents to finish');
    expect(h.tr.get('s')).toMatchObject({ state: 'done', agents: 2 });
    // The client takes every done as a new stop (✓, a notification).
    expect(h.events).toHaveLength(told);
  });

  it('goes back to working when claude starts again by itself', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(6000);
    h.tr.note('s', CLAUDE_REST);
    h.advance(SETTLE_MS);
    h.advance(60_000);
    h.tr.note('s', CLAUDE_WORK_B);
    expect(h.tr.get('s')?.state).toBe('working');
  });

  it('ignores untracked tabs and forgets ended ones', () => {
    const h = harness();
    h.tr.note('x', CLAUDE_WORK_A);
    expect(h.tr.get('x')).toBeNull();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(5000);
    h.tr.note('s', CLAUDE_REST);
    h.tr.forget('s');
    h.advance(SETTLE_MS); // the pending settle timer was cleared
    expect(h.tr.get('s')).toBeNull();
    expect(h.events.at(-1)).toEqual(['s', null]);
  });

  it('snapshots every tracked tab', () => {
    const h = harness();
    h.tr.track('a');
    h.tr.track('b');
    h.tr.note('b', CODEX_WORK);
    expect(h.tr.snapshot().map((s) => [s.id, s.state])).toEqual([['a', 'idle'], ['b', 'working']]);
  });

  it('keeps plain output cheap: no title, no change', () => {
    const h = harness();
    h.tr.track('s');
    for (let i = 0; i < 1000; i++) h.tr.note('s', 'line of output\r\n');
    expect(h.events.map(([, i]) => i?.state)).toEqual(['idle']);
  });

  it('tells listeners a tab is watched as soon as it is tracked', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.track('s');
    expect(h.events).toEqual([['s', { state: 'idle', since: h.at() }]]);
  });

  it('keeps a lone ESC that follows a finished non-title OSC', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(5000);
    h.tr.note('s', 'link\x1b]8;;https://x\x07\x1b');
    h.tr.note('s', ']0;✳ work\x07');
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('done');
  });

  it('reads a prompt split across two chunks', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(6000);
    h.tr.note('s', CLAUDE_REST + 'Do you want to pro');
    h.advance(10);
    h.tr.note('s', 'ceed?\r\n ❯ 1. Yes');
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('input');
  });

  it('reads cue words drawn with cursor moves for spaces', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(6000);
    h.tr.note('s', CLAUDE_REST + 'Do\x1b[1Cyou\x1b[1Cwant\x1b[1Cto\x1b[1Cmake\x1b[1Cthis\x1b[1Cedit to a.ts?');
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')?.state).toBe('input');
  });

  it('counts a quick permission request however short the run', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(500);
    h.tr.note('s', CLAUDE_REST + 'Do you want to proceed?');
    h.advance(SETTLE_MS);
    expect(h.tr.get('s')).toMatchObject({ state: 'input', runMs: 500 });
  });

  it('stops looking for a late prompt after a while', () => {
    const h = harness();
    h.tr.track('s');
    h.tr.note('s', CLAUDE_WORK_A);
    h.advance(6000);
    h.tr.note('s', CLAUDE_REST);
    h.advance(SETTLE_MS);
    h.advance(LATE_INPUT_MS + 1);
    h.tr.note('s', 'Do you want to proceed?');
    expect(h.tr.get('s')?.state).toBe('done');
  });
});

describe('titleState (tab schedules)', () => {
  const CMD = title('C:\\Windows\\System32\\cmd.exe');
  const CMD_RUN = title('C:\\Windows\\System32\\cmd.exe - claude');
  const CMD_ADMIN = title('Administrator: C:\\Windows\\System32\\cmd.exe');

  it('claude: nothing until its own title; ✳ rests, a spinner works', () => {
    const { tr } = harness();
    tr.track('a', 'claude');
    expect(tr.titleState('a')).toEqual({ cliSeen: false, shellTitle: false, resting: false });
    tr.note('a', CMD_RUN + title('Claude Code'));
    expect(tr.titleState('a')).toMatchObject({ cliSeen: false, shellTitle: true });
    tr.note('a', CLAUDE_REST);
    expect(tr.titleState('a')).toEqual({ cliSeen: true, shellTitle: false, resting: true });
    tr.note('a', CLAUDE_WORK_A);
    expect(tr.titleState('a')).toEqual({ cliSeen: true, shellTitle: false, resting: false });
    tr.note('a', title(''));
    expect(tr.titleState('a')).toEqual({ cliSeen: true, shellTitle: false, resting: false });
    tr.note('a', CMD);
    expect(tr.titleState('a')).toEqual({ cliSeen: true, shellTitle: true, resting: false });
  });

  it('a CLI title that mentions the shell is still the CLI', () => {
    const { tr } = harness();
    tr.track('a', 'claude');
    tr.note('a', title('✳ PowerShell 스크립트 수정'));
    expect(tr.titleState('a')).toMatchObject({ shellTitle: false, resting: true });
    tr.note('a', title('◐ C:\\Windows\\System32\\cmd.exe 고치기'));
    expect(tr.titleState('a')).toMatchObject({ shellTitle: false, resting: false });
    tr.track('c', 'codex');
    tr.note('c', title('powershell-tools'));
    expect(tr.titleState('c')).toEqual({ cliSeen: true, shellTitle: false, resting: true });
    tr.note('c', title('cmd.exe notes'));
    expect(tr.titleState('c')).toMatchObject({ shellTitle: false, resting: true });
  });

  it('codex: its plain title rests, braille works; cmd title after it', () => {
    const { tr } = harness();
    tr.track('c', 'codex');
    tr.note('c', CMD_RUN);
    expect(tr.titleState('c')).toMatchObject({ cliSeen: false });
    tr.note('c', CODEX_REST);
    expect(tr.titleState('c')).toEqual({ cliSeen: true, shellTitle: false, resting: true });
    tr.note('c', CODEX_WORK);
    expect(tr.titleState('c')).toMatchObject({ resting: false });
    tr.note('c', CMD_ADMIN);
    expect(tr.titleState('c')).toEqual({ cliSeen: true, shellTitle: true, resting: false });
  });

  it('null for an untracked tab', () => {
    const { tr } = harness();
    expect(tr.titleState('x')).toBeNull();
  });
});