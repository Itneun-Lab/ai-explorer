import { describe, expect, it } from 'vitest';
import type { SessionRow } from '../types/session.js';
import { WIN32_ESCAPE } from '../session/win32Input.js';
import { KEYED_QUIET_MS } from '../schedule/constants.js';
import { keyBlock, keyBytes, listTabs, REMOTE_KEYS, type TabAccessDeps } from './tabAccess.js';

const NOW = 10_000_000;

const row = (id: string, over: Partial<SessionRow> = {}): SessionRow => ({
  id, tool: 'claude', cwd: `C:\\work\\${id}`, command: null, profile: null, paneId: null, tabLabel: null,
  cliSessionId: null, status: 'running', exitCode: null, createdAt: 0, lastSeenAt: 0, closedAt: null,
  pinnedAt: null, groupId: null, groupSlot: null, standbyAt: null, tabOrder: null, tabNote: null, model: null, effort: null, ...over,
});

interface Fake {
  rows?: SessionRow[];
  groups?: { id: string; name: string; layout: 'two' | 'four'; sortOrder: number; closedAt?: number | null }[];
  work?: Record<string, 'idle' | 'working' | 'done' | 'input' | null>;
  cli?: Record<string, 'starting' | 'up' | 'gone'>;
  keyed?: Record<string, number | null>;
  drafts?: Set<string>;
  pcDrafts?: Set<string>;
  hold?: Record<string, 'using' | 'watching'>;
  own?: Record<string, number | null>;
  outside?: (id: string, own: number | null) => string | null;
  /** Work info beyond the state: since / runMs per tab. */
  workTime?: Record<string, { since: number; runMs?: number; unfinished?: true }>;
}

function deps(f: Fake = {}): TabAccessDeps {
  return {
    rows: () => f.rows ?? [],
    groups: () => f.groups ?? [],
    workInfo: (id) => {
      const s = f.work && id in f.work ? f.work[id] : 'idle';
      return s ? { state: s, since: 0, ...f.workTime?.[id] } : null;
    },
    cliState: (id) => f.cli?.[id] ?? 'up',
    lastKeyedAt: (id) => f.keyed?.[id] ?? null,
    hasDraft: (id) => f.drafts?.has(id) ?? false,
    pcDraft: (id) => f.pcDrafts?.has(id) ?? false,
    outsideBlock: f.outside ?? (() => null),
    holdOf: (id) => f.hold?.[id] ?? null,
    ownKeysAt: (id) => f.own?.[id] ?? null,
    now: () => NOW,
  };
}

describe('keyBytes', () => {
  it('passes digits through and maps enter', () => {
    expect(REMOTE_KEYS).toEqual(['1', '2', '3', 'enter', 'esc']);
    for (const k of ['1', '2', '3'] as const) {
      expect(keyBytes(k, true)).toBe(k);
      expect(keyBytes(k, false)).toBe(k);
    }
    expect(keyBytes('enter', true)).toBe('\r');
    expect(keyBytes('enter', false)).toBe('\r');
  });
  it('esc depends on the host', () => {
    expect(keyBytes('esc', true)).toBe(WIN32_ESCAPE);
    expect(keyBytes('esc', false)).toBe('\x1b');
  });
});

describe('listTabs workAt', () => {
  const workAt = (r: SessionRow, f: Fake = {}) => listTabs(deps({ rows: [r], ...f }))[0]!.workAt;
  it('is the work start while working and the stop time after', () => {
    for (const s of ['working', 'done', 'input'] as const) {
      expect(workAt(row('a'), { work: { a: s }, workTime: { a: { since: 1234 } } })).toBe(1234);
    }
  });
  it('is null for a tab that never worked', () => {
    expect(workAt(row('a'), { work: { a: 'idle' }, workTime: { a: { since: 1234 } } })).toBeNull();
    expect(workAt(row('a'), { work: { a: null } })).toBeNull();
  });
  it('counts an idle tab after a short run', () => {
    expect(workAt(row('a'), { work: { a: 'idle' }, workTime: { a: { since: 99, runMs: 800 } } })).toBe(99);
  });
  it('keeps the last known time for standby tabs', () => {
    const standby = row('a', { status: 'orphaned', standbyAt: 5 });
    expect(workAt(standby, { work: { a: 'done' }, workTime: { a: { since: 77 } } })).toBe(77);
    expect(workAt(standby, { work: { a: null } })).toBeNull();
  });
  it('falls back to the remembered time once the tracker forgot the tab', () => {
    const standby = row('a', { status: 'orphaned', standbyAt: 5 });
    const d = { ...deps({ rows: [standby], work: { a: null } }), lastWorkAt: (id: string) => (id === 'a' ? 4321 : null) };
    expect(listTabs(d)[0]!.workAt).toBe(4321);
  });
});

describe('listTabs state mapping', () => {
  const stateOf = (r: SessionRow, f: Fake = {}) => listTabs(deps({ rows: [r], ...f }))[0]!.state;
  it('maps running tabs', () => {
    expect(stateOf(row('a'), { cli: { a: 'starting' } })).toBe('starting');
    expect(stateOf(row('a'), { cli: { a: 'gone' } })).toBe('exited');
    expect(stateOf(row('a'), { work: { a: 'working' } })).toBe('working');
    expect(stateOf(row('a'), { work: { a: 'done' } })).toBe('done');
    expect(stateOf(row('a'), { work: { a: 'done' }, workTime: { a: { since: 1, unfinished: true } } })).toBe('background');
    expect(stateOf(row('a'), { work: { a: 'input' } })).toBe('input');
    expect(stateOf(row('a'), { work: { a: 'idle' } })).toBe('idle');
    expect(stateOf(row('a'), { work: { a: null } })).toBe('idle');
  });
  it('maps orphaned tabs', () => {
    expect(stateOf(row('a', { status: 'orphaned', standbyAt: 5 }))).toBe('standby');
    expect(stateOf(row('a', { status: 'orphaned' }))).toBe('closed');
  });
});

describe('listTabs fields', () => {
  it('names a tab by label, else folder name', () => {
    const t = listTabs(deps({ rows: [row('a', { tabLabel: '내 탭' }), row('b', { cwd: 'D:\\x\\proj' })] }));
    expect(t.map((x) => x.name)).toEqual(['내 탭', 'proj']);
  });
  it('ai only for claude and codex', () => {
    const t = listTabs(deps({ rows: [row('a'), row('b', { tool: 'codex' }), row('c', { tool: 'shell' }), row('d', { tool: 'opencode' })] }));
    expect(t.map((x) => x.ai)).toEqual([true, true, false, false]);
    expect(t[2]).toMatchObject({ canInstruct: false, canKeys: false, canEsc: false, reason: '보기만 하는 탭입니다' });
  });
  it('allowed tab has no reason', () => {
    expect(listTabs(deps({ rows: [row('a')] }))[0]).toMatchObject({ canInstruct: true, canKeys: true, canEsc: true, reason: null, group: null });
  });
  it('passes own-keys time to outsideBlock', () => {
    const seen: (number | null)[] = [];
    listTabs(deps({ rows: [row('a')], own: { a: 42 }, outside: (_id, own) => { seen.push(own); return null; } }));
    expect(seen).toEqual([42]);
  });
  it('instruct block wins the reason; keys may still be allowed', () => {
    const t = listTabs(deps({ rows: [row('a')], outside: () => '예약 대기' }))[0]!;
    expect(t).toMatchObject({ canInstruct: false, canKeys: true, reason: '예약 대기' });
  });
  it('key block gives the reason when instruct is fine', () => {
    const t = listTabs(deps({ rows: [row('a')], work: { a: 'working' } }))[0]!;
    expect(t).toMatchObject({ canInstruct: true, canKeys: false, canEsc: true, reason: '작업 중입니다. 끝난 뒤 보낼 수 있습니다' });
  });
  it('Esc stays off when the PC typed just now', () => {
    const t = listTabs(deps({ rows: [row('a')], work: { a: 'working' }, keyed: { a: NOW - 1000 } }))[0]!;
    expect(t).toMatchObject({ canKeys: false, canEsc: false });
  });
  it('both blocked: instruct reason first', () => {
    const t = listTabs(deps({ rows: [row('a')], hold: { a: 'using' }, outside: () => 'X' }))[0]!;
    expect(t).toMatchObject({ canInstruct: false, canKeys: false, canEsc: false, reason: 'X' });
  });
});

describe('listTabs order (mirrors web-client groupModel.arrange/sortGroups)', () => {
  const groups = [
    { id: 'g2', name: '둘째', layout: 'two' as const, sortOrder: 2 },
    { id: 'g1', name: '첫째', layout: 'four' as const, sortOrder: 1 },
  ];
  it('groups by sortOrder, tabs by slot, ungrouped last by tabOrder', () => {
    const rows = [
      row('u2', { tabOrder: 2 }), row('u0', { tabOrder: 0 }), row('un'),
      row('b', { groupId: 'g2', groupSlot: 1 }), row('a1', { groupId: 'g1', groupSlot: 3 }), row('a0', { groupId: 'g1', groupSlot: 0 }),
    ];
    const t = listTabs(deps({ rows, groups }));
    expect(t.map((x) => x.id)).toEqual(['a0', 'a1', 'b', 'u0', 'u2', 'un']);
    expect(t[0]!.group).toEqual({ id: 'g1', name: '첫째' });
    expect(t[2]!.group).toEqual({ id: 'g2', name: '둘째' });
    expect(t[3]!.group).toBeNull();
  });
  it('slot clash: running wins, then recent; loser goes ungrouped', () => {
    const rows = [
      row('old', { groupId: 'g1', groupSlot: 1, status: 'orphaned', lastSeenAt: 9 }),
      row('live', { groupId: 'g1', groupSlot: 1, lastSeenAt: 1 }),
    ];
    const t = listTabs(deps({ rows, groups }));
    expect(t.map((x) => [x.id, x.group?.id ?? null])).toEqual([['live', 'g1'], ['old', null]]);
  });
  it('unknown group, bad slot, and unslotted tabs are ungrouped; exited rows are hidden', () => {
    const rows = [
      row('z', { groupId: 'nope', groupSlot: 0 }), row('far', { groupId: 'g2', groupSlot: 2 }),
      row('ns', { groupId: 'g1', groupSlot: null }), row('e', { status: 'exited' }),
    ];
    const t = listTabs(deps({ rows, groups }));
    expect(t.map((x) => x.id)).toEqual(['z', 'far', 'ns']);
    expect(t.every((x) => x.group === null)).toBe(true);
  });
  it('a closed group and its tabs are not listed — they do not spill into ungrouped', () => {
    const closed = [{ ...groups[0]!, closedAt: 5 }, groups[1]!];
    const rows = [
      row('b', { groupId: 'g2', groupSlot: 1, status: 'orphaned' }), row('b2', { groupId: 'g2', groupSlot: null, status: 'orphaned' }),
      row('a0', { groupId: 'g1', groupSlot: 0 }), row('u'),
    ];
    const t = listTabs(deps({ rows, groups: closed }));
    expect(t.map((x) => x.id)).toEqual(['a0', 'u']);
  });
  it('a closed group with a running tab counts as open (the daemon reopens it on start)', () => {
    const closed = [{ ...groups[0]!, closedAt: 5 }, groups[1]!];
    const rows = [
      row('live', { groupId: 'g2', groupSlot: 0 }), row('rest', { groupId: 'g2', groupSlot: 1, status: 'orphaned' }),
    ];
    const t = listTabs(deps({ rows, groups: closed }));
    expect(t.map((x) => [x.id, x.group?.id ?? null])).toEqual([['live', 'g2'], ['rest', 'g2']]);
  });
  it('equal sortOrder falls back to id', () => {
    const g = [{ id: 'b', name: 'B', layout: 'two' as const, sortOrder: 1 }, { id: 'a', name: 'A', layout: 'two' as const, sortOrder: 1 }];
    const rows = [row('x', { groupId: 'b', groupSlot: 0 }), row('y', { groupId: 'a', groupSlot: 0 })];
    expect(listTabs(deps({ rows, groups: g })).map((t) => t.id)).toEqual(['y', 'x']);
  });
});

describe('keyBlock', () => {
  const R = [row('a')];
  it('rule 1: lookup and state', () => {
    expect(keyBlock(deps(), 'zz')).toBe('탭을 찾을 수 없습니다');
    expect(keyBlock(deps({ rows: [row('s', { tool: 'shell' })] }), 's')).toBe('지시는 Claude·Codex 탭만 됩니다');
    const closed = '대기 중이거나 닫힌 탭은 원격에서 지시할 수 없습니다';
    expect(keyBlock(deps({ rows: [row('a', { status: 'orphaned', standbyAt: 1 })] }), 'a')).toBe(closed);
    expect(keyBlock(deps({ rows: [row('a', { status: 'exited' })] }), 'a')).toBe(closed);
    expect(keyBlock(deps({ rows: R, cli: { a: 'gone' } }), 'a')).toBe(closed);
    expect(keyBlock(deps({ rows: R, cli: { a: 'starting' } }), 'a')).toBe('CLI 준비 중');
  });
  it('rule 2: held by a schedule', () => {
    const msg = '예약이 이 탭을 쓰는 중입니다';
    expect(keyBlock(deps({ rows: R, hold: { a: 'using' } }), 'a')).toBe(msg);
    expect(keyBlock(deps({ rows: R, hold: { a: 'using' } }), 'a', 'esc')).toBe(msg);
    // only watching the work its prompt started: Esc may stop that work
    expect(keyBlock(deps({ rows: R, hold: { a: 'watching' } }), 'a', '1')).toBe(msg);
    expect(keyBlock(deps({ rows: R, hold: { a: 'watching' }, work: { a: 'working' } }), 'a', 'esc')).toBeNull();
  });
  it('rule 3: working blocks every key but Esc', () => {
    const msg = '작업 중입니다. 끝난 뒤 보낼 수 있습니다';
    for (const k of [undefined, '1', '2', '3', 'enter'] as const) {
      expect(keyBlock(deps({ rows: R, work: { a: 'working' } }), 'a', k)).toBe(msg);
    }
    expect(keyBlock(deps({ rows: R, work: { a: 'working' } }), 'a', 'esc')).toBeNull();
  });
  it('Esc still obeys the closed, PC-typing and draft rules', () => {
    expect(keyBlock(deps({ rows: R, cli: { a: 'starting' } }), 'a', 'esc')).toBe('CLI 준비 중');
    expect(keyBlock(deps({ rows: R, work: { a: 'working' }, keyed: { a: NOW - 1000 } }), 'a', 'esc')).toBe('PC에서 방금 입력한 내용이 있습니다');
    expect(keyBlock(deps({ rows: R, work: { a: 'working' }, drafts: new Set(['a']) }), 'a', 'esc')).toBe('PC 입력창에 쓰다 만 글이 있습니다');
    // after its own prompt, the remote may stop the work it started
    expect(keyBlock(deps({ rows: R, work: { a: 'working' }, keyed: { a: NOW - 1000 }, own: { a: NOW - 1000 } }), 'a', 'esc')).toBeNull();
  });
  it('rule 4: recent PC keys block unless they are the remote own', () => {
    const msg = 'PC에서 방금 입력한 내용이 있습니다';
    expect(keyBlock(deps({ rows: R, keyed: { a: NOW - 1000 } }), 'a')).toBe(msg);
    expect(keyBlock(deps({ rows: R, keyed: { a: NOW - KEYED_QUIET_MS + 1 } }), 'a')).toBe(msg);
    expect(keyBlock(deps({ rows: R, keyed: { a: NOW - KEYED_QUIET_MS } }), 'a')).toBeNull();
    // own keys: keyedAt <= ownKeysAt is ignored
    expect(keyBlock(deps({ rows: R, keyed: { a: NOW - 1000 }, own: { a: NOW - 1000 } }), 'a')).toBeNull();
    expect(keyBlock(deps({ rows: R, keyed: { a: NOW - 1000 }, own: { a: NOW - 500 } }), 'a')).toBeNull();
    // PC key after our own still blocks
    expect(keyBlock(deps({ rows: R, keyed: { a: NOW - 500 }, own: { a: NOW - 1000 } }), 'a')).toBe(msg);
  });
  it('rule 5: draft blocks unless input state or own keys', () => {
    const msg = 'PC 입력창에 쓰다 만 글이 있습니다';
    const d = new Set(['a']);
    expect(keyBlock(deps({ rows: R, drafts: d }), 'a')).toBe(msg);
    expect(keyBlock(deps({ rows: R, drafts: d, work: { a: 'input' } }), 'a')).toBeNull();
    // own-keys exception: draft stems from our own typing (last key not newer than ours)
    expect(keyBlock(deps({ rows: R, drafts: d, keyed: { a: NOW - KEYED_QUIET_MS - 5 }, own: { a: NOW - KEYED_QUIET_MS - 5 } }), 'a')).toBeNull();
    // PC key newer than ours (but old) keeps the draft block
    expect(keyBlock(deps({ rows: R, drafts: d, keyed: { a: NOW - KEYED_QUIET_MS - 5 }, own: { a: NOW - KEYED_QUIET_MS - 10 } }), 'a')).toBe(msg);
    // draft with no key record at all and no own keys still blocks
    expect(keyBlock(deps({ rows: R, drafts: d, keyed: { a: null }, own: { a: NOW } }), 'a')).toBe(msg);
    // our key went in on top of a PC draft: the draft stays the PC's
    const old = NOW - KEYED_QUIET_MS - 5;
    expect(keyBlock(deps({ rows: R, drafts: d, pcDrafts: d, keyed: { a: old }, own: { a: old } }), 'a')).toBe(msg);
  });
  it('rule 6: clear', () => {
    expect(keyBlock(deps({ rows: R, work: { a: 'done' } }), 'a')).toBeNull();
    expect(keyBlock(deps({ rows: R, work: { a: 'input' }, keyed: { a: NOW - KEYED_QUIET_MS - 1 } }), 'a')).toBeNull();
  });
});
