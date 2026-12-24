import { describe, expect, it } from 'vitest';
import type { TabInfo } from './api/types';
import { TAB_INFO_STATE_LABELS, formatInfoTime, hasCliConversation, tabInfoRows, tabTooltip, toolLabel, trackedConversationId } from './tabInfoText';

const U = '11111111-2222-4333-8444-555555555555';

function info(over: Partial<TabInfo> = {}): TabInfo {
  return {
    id: 's-1', tabLabel: '내 탭', tool: 'claude', command: null, profile: null, cwd: 'D:\\work\\proj',
    state: 'running', createdAt: new Date(2026, 11, 15, 9, 5, 7).getTime(), lastSeenAt: new Date(2026, 11, 15, 16, 30, 0).getTime(),
    logDir: 'D:\\data\\sessions\\s-1', conversation: { id: U, title: '로그인 고치기' },
    ...over,
  };
}

describe('tabTooltip', () => {
  it('adds the CLI title and id below the tab’s usual tooltip', () => {
    expect(tabTooltip('내 탭', info())).toBe(`내 탭\nCLI 대화 제목: 로그인 고치기\nCLI 대화 id: ${U}`);
    expect(tabTooltip('내 탭 (대기 중)', info())).toMatch(/^내 탭 \(대기 중\)\n/);
  });

  it('says 없음 for a title or id the tab does not have (yet)', () => {
    expect(tabTooltip('x', info({ conversation: { id: U, title: null } }))).toBe(`x\nCLI 대화 제목: 없음\nCLI 대화 id: ${U}`);
    expect(tabTooltip('x', info({ tool: 'agy', conversation: { id: null, title: null } }))).toBe('x\nCLI 대화 제목: 없음\nCLI 대화 id: 없음');
  });

  it('is the base text as it was without info, and for a tab with no CLI conversation', () => {
    expect(tabTooltip('내 탭', null)).toBe('내 탭');
    expect(tabTooltip('내 탭', info({ tool: 'shell', conversation: null }))).toBe('내 탭');
  });
});

describe('formatInfoTime', () => {
  it('local time to the second', () => {
    expect(formatInfoTime(new Date(2026, 11, 5, 9, 5, 7).getTime())).toBe('2026-12-05 09:05:07');
    expect(formatInfoTime(Number.NaN)).toBe('없음');
  });
});

describe('tabInfoRows', () => {
  const byKey = (i: TabInfo): Record<string, ReturnType<typeof tabInfoRows>[number]> =>
    Object.fromEntries(tabInfoRows(i).map((r) => [r.key, r]));

  it('lists name, CLI, conversation id and title, folder, command, state, times, session id and log folder', () => {
    const rows = tabInfoRows(info({ command: 'claude' }));
    expect(rows.map((r) => r.key)).toEqual([
      'label', 'tool', 'conversationId', 'conversationTitle', 'cwd', 'command', 'state', 'createdAt', 'lastSeenAt', 'id', 'logDir',
    ]);
    const r = byKey(info({ command: 'claude' }));
    expect(r['label']).toMatchObject({ value: '내 탭', copy: '내 탭' });
    expect(r['tool']!.value).toBe('Claude');
    expect(r['conversationId']).toMatchObject({ value: U, copy: U });
    expect(r['conversationTitle']).toMatchObject({ value: '로그인 고치기', copy: '로그인 고치기' });
    expect(r['cwd']).toMatchObject({ value: 'D:\\work\\proj', copy: 'D:\\work\\proj' });
    expect(r['command']).toMatchObject({ value: 'claude', copy: 'claude' });
    expect(r['state']!.value).toBe(TAB_INFO_STATE_LABELS.running);
    expect(r['createdAt']!.value).toBe('2026-12-15 09:05:07');
    expect(r['lastSeenAt']!.value).toBe('2026-12-15 16:30:00');
    expect(r['id']).toMatchObject({ value: 's-1', copy: 's-1' });
    expect(r['logDir']).toMatchObject({ value: 'D:\\data\\sessions\\s-1', copy: 'D:\\data\\sessions\\s-1' });
  });

  it('a value that is not there reads 없음 and has nothing to copy', () => {
    const r = byKey(info({ tabLabel: null, conversation: { id: null, title: null } }));
    expect(r['label']).toMatchObject({ value: '없음' });
    expect(r['label']!.copy).toBeUndefined();
    expect(r['conversationId']).toMatchObject({ value: '없음' });
    expect(r['conversationId']!.copy).toBeUndefined();
    expect(r['conversationTitle']!.copy).toBeUndefined();
  });

  it('no stored command: says so, nothing to copy; the user’s extra flags are noted as not included', () => {
    const r = byKey(info({ command: null }))['command']!;
    expect(r.value).toBe('claude (저장된 명령 없음)');
    expect(r.copy).toBeUndefined();
    expect(r.note).toContain('추가 옵션');
  });

  it('agy has no title source; a terminal has no conversation rows; a profile shows when set', () => {
    const agy = byKey(info({ tool: 'agy', conversation: { id: U, title: null } }));
    expect(agy['tool']!.value).toBe('Antigravity');
    expect(agy['conversationTitle']!.note).toContain('제공하지 않습니다');
    const sh = tabInfoRows(info({ tool: 'shell', conversation: null, profile: 'pwsh' })).map((r) => r.key);
    expect(sh).not.toContain('conversationId');
    expect(sh).not.toContain('conversationTitle');
    expect(sh).toContain('profile');
  });

  it('every state has words', () => {
    for (const s of ['running', 'starting', 'cli-gone', 'standby', 'closed', 'exited'] as const) {
      expect(byKey(info({ state: s }))['state']!.value).toBe(TAB_INFO_STATE_LABELS[s]);
      expect(TAB_INFO_STATE_LABELS[s].length).toBeGreaterThan(0);
    }
  });
});

describe('tool and id helpers', () => {
  it('only claude, codex and agy tabs have a CLI conversation', () => {
    for (const t of ['claude', 'codex', 'agy']) expect(hasCliConversation(t), t).toBe(true);
    for (const t of ['shell', 'cursor', 'opencode', '']) expect(hasCliConversation(t), t).toBe(false);
  });

  it('the tracked id is the row’s id when it is a conversation id, else none (as the daemon reports it)', () => {
    expect(trackedConversationId(U)).toBe(U);
    expect(trackedConversationId(U.toUpperCase())).toBe(U.toUpperCase());
    expect(trackedConversationId('not-an-id')).toBeNull();
    expect(trackedConversationId('')).toBeNull();
    expect(trackedConversationId(null)).toBeNull();
    expect(trackedConversationId(undefined)).toBeNull();
  });

  it('the tool’s name in the app, or the stored name when it is not one of them', () => {
    expect(toolLabel('agy')).toBe('Antigravity');
    expect(toolLabel('claude')).toBe('Claude');
    expect(toolLabel('gemini')).toBe('gemini');
  });
});

describe('tabInfoRows — 모델·effort', () => {
  const rows = (i: TabInfo, tm?: Parameters<typeof tabInfoRows>[1]): ReturnType<typeof tabInfoRows> => tabInfoRows(i, tm);
  const find = (r: ReturnType<typeof tabInfoRows>, key: string): ReturnType<typeof tabInfoRows>[number] | undefined => r.find((x) => x.key === key);

  it('shows the tab’s model and effort right after the CLI', () => {
    const r = rows(info(), { model: 'opus', effort: 'high' });
    const keys = r.map((x) => x.key);
    expect(keys.slice(keys.indexOf('tool'), keys.indexOf('tool') + 3)).toEqual(['tool', 'model', 'effort']);
    expect(find(r, 'model')).toMatchObject({ label: '모델', value: 'opus', copy: 'opus' });
    expect(find(r, 'effort')).toMatchObject({ label: 'effort', value: 'high', copy: 'high' });
  });

  it('a tab with neither says CLI 기본값 (and has nothing to copy)', () => {
    const r = rows(info(), { model: null, effort: null });
    expect(find(r, 'model')).toMatchObject({ value: 'CLI 기본값' });
    expect(find(r, 'effort')).toMatchObject({ value: 'CLI 기본값' });
    expect(find(r, 'model')!.copy).toBeUndefined();
    expect(find(r, 'effort')!.copy).toBeUndefined();
    expect(find(rows(info(), { model: 'opus' }), 'effort')).toMatchObject({ value: 'CLI 기본값' });
  });

  it('has no model rows without the tab’s values, for a terminal, or for a tab started by another command', () => {
    expect(find(rows(info()), 'model')).toBeUndefined();
    expect(find(rows(info({ tool: 'shell', conversation: null }), { model: null, effort: null }), 'model')).toBeUndefined();
    expect(find(rows(info({ command: 'D:\\tools\\my-claude.cmd' }), { model: null, effort: null }), 'model')).toBeUndefined();
    expect(find(rows(info({ command: 'claude' }), { model: null, effort: null }), 'model')).toBeDefined();
    expect(find(rows(info({ command: 'Claude' }), { model: null, effort: null }), 'model')).toBeDefined(); // case does not matter, as in the daemon
  });

  it('the rows of a call with no values are the ones it always had', () => {
    expect(rows(info({ command: 'claude' })).map((x) => x.key)).toEqual([
      'label', 'tool', 'conversationId', 'conversationTitle', 'cwd', 'command', 'state', 'createdAt', 'lastSeenAt', 'id', 'logDir',
    ]);
  });
});
