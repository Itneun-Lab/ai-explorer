import { describe, expect, it } from 'vitest';
import { decideTwin, findOpenForReopen, findTwin, samePath, twinName } from './twinTab';
import type { SessionRow } from './api/types';

const row = (over: Partial<SessionRow> = {}): SessionRow => ({
  id: 'old-1', tool: 'claude', cwd: 'D:\\work\\proj', command: null, profile: null, paneId: 'pane-top-left', tabLabel: 'proj',
  cliSessionId: null, status: 'running', exitCode: null, createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null,
  groupId: null, groupSlot: null, ...over,
});
const NONE = { model: null, effort: null };

describe('samePath', () => {
  it('ignores case, the kind of slash and a trailing separator', () => {
    expect(samePath('D:\\Work\\Proj', 'd:/work/proj/')).toBe(true);
    expect(samePath('D:\\work\\proj', 'D:\\work\\other')).toBe(false);
  });
});

describe('findTwin: which rows count as the tab already open', () => {
  it('a running tab and a closed or 대기 (orphaned) one count', () => {
    expect(findTwin([row({ status: 'running' })], 'claude', 'D:\\work\\proj')?.id).toBe('old-1');
    expect(findTwin([row({ status: 'orphaned' })], 'claude', 'D:\\work\\proj')?.id).toBe('old-1');
    expect(findTwin([row({ status: 'orphaned', standbyAt: 5 })], 'claude', 'd:/WORK/proj/')?.id).toBe('old-1');
  });

  it('a row that ended (exited) does not: that is the same rule in both new-tab menus', () => {
    expect(findTwin([row({ status: 'exited' })], 'claude', 'D:\\work\\proj')).toBeUndefined();
  });

  it('another CLI or another folder is no twin', () => {
    expect(findTwin([row({ tool: 'codex' })], 'claude', 'D:\\work\\proj')).toBeUndefined();
    expect(findTwin([row()], 'claude', 'D:\\work\\proj2')).toBeUndefined();
  });

  it('takes the live one when an exited row of the folder comes first', () => {
    expect(findTwin([row({ id: 'gone', status: 'exited' }), row({ id: 'live' })], 'claude', 'D:\\work\\proj')?.id).toBe('live');
  });
});

describe('decideTwin', () => {
  it('no twin: create as asked, resume kept', () => {
    expect(decideTwin([], 'claude', 'D:\\work\\proj', true, NONE)).toEqual({ kind: 'create', resume: true });
    expect(decideTwin([], 'claude', 'D:\\work\\proj', false, NONE)).toEqual({ kind: 'create', resume: false });
  });

  it('claude with a twin: ask (running, closed and 대기 alike)', () => {
    for (const over of [{ status: 'running' }, { status: 'orphaned' }, { status: 'orphaned', standbyAt: 9 }] as const) {
      const d = decideTwin([row(over)], 'claude', 'D:\\work\\proj', true, NONE);
      expect(d.kind).toBe('ask');
      expect(d.kind === 'ask' && d.twin.id).toBe('old-1');
    }
  });

  it('codex, agy and the rest with a twin: move there, no question', () => {
    for (const tool of ['codex', 'agy', 'opencode'] as const) {
      const d = decideTwin([row({ tool })], tool, 'D:\\work\\proj', true, NONE);
      expect(d.kind).toBe('go');
      expect(d.kind === 'go' && d.twin.id).toBe('old-1');
    }
  });

  it('a model or effort picked: a tab of its own that does not resume, for every CLI', () => {
    expect(decideTwin([row()], 'claude', 'D:\\work\\proj', true, { model: 'opus', effort: null })).toEqual({ kind: 'create', resume: false });
    expect(decideTwin([row()], 'claude', 'D:\\work\\proj', true, { model: null, effort: 'max' })).toEqual({ kind: 'create', resume: false });
    expect(decideTwin([row({ tool: 'codex' })], 'codex', 'D:\\work\\proj', true, { model: 'gpt-5.5', effort: null })).toEqual({ kind: 'create', resume: false });
  });

  it('an exited row alone is no twin: resume as asked', () => {
    expect(decideTwin([row({ status: 'exited' })], 'claude', 'D:\\work\\proj', true, NONE)).toEqual({ kind: 'create', resume: true });
  });
});

describe('twinName', () => {
  it('is the tab’s name, else the CLI’s', () => {
    expect(twinName({ tabLabel: 'proj', tool: 'claude' })).toBe('proj');
    expect(twinName({ tabLabel: null, tool: 'claude' })).toBe('claude');
  });
});

describe('findOpenForReopen: Ctrl+Shift+T must not start a second process on an open conversation', () => {
  const U = '11111111-2222-4333-8444-555555555555';
  const V = '99999999-8888-4777-8666-555555555555';
  const closed = (id?: string) => ({ tool: 'claude' as const, cwd: 'D:\\work\\proj', ...(id ? { cliSessionId: id } : {}) });

  it('a running or closed tab on the same conversation id (any folder) is the one to go to', () => {
    expect(findOpenForReopen([row({ cliSessionId: U })], closed(U))?.id).toBe('old-1');
    expect(findOpenForReopen([row({ cliSessionId: U, status: 'orphaned' })], closed(U))?.id).toBe('old-1');
    expect(findOpenForReopen([row({ cliSessionId: U, cwd: 'D:\\elsewhere' })], closed(U))?.id).toBe('old-1');
  });

  it('a twin on another conversation is no reason not to reopen', () => {
    expect(findOpenForReopen([row({ cliSessionId: V })], closed(U))).toBeUndefined();
  });

  it('a tab of the same CLI and folder with no tracked id may be on it: go there', () => {
    expect(findOpenForReopen([row({ cliSessionId: null })], closed(U))?.id).toBe('old-1');
    expect(findOpenForReopen([row({ cliSessionId: 'not-an-id' })], closed(U))?.id).toBe('old-1');
  });

  it('an untracked tab on another folder or CLI does not count', () => {
    expect(findOpenForReopen([row({ cwd: 'D:\\other' })], closed(U))).toBeUndefined();
    expect(findOpenForReopen([row({ tool: 'codex' })], closed(U))).toBeUndefined();
  });

  it('an ended row does not count', () => {
    expect(findOpenForReopen([row({ cliSessionId: U, status: 'exited' })], closed(U))).toBeUndefined();
  });

  it('an entry with no id: any tab on that CLI and folder', () => {
    expect(findOpenForReopen([row({ cliSessionId: V })], closed())?.id).toBe('old-1');
    expect(findOpenForReopen([], closed())).toBeUndefined();
  });
});
