import { describe, expect, it } from 'vitest';
import {
  menuBelowButton, menuFailText, tabMenuItems, TAB_MENU_VARIANTS, type TabMenuTab, type TabMenuVariant,
} from './tabMenu';

const tab = (over: Partial<TabMenuTab> = {}): TabMenuTab => ({ status: 'running', tabNote: null, pinnedAt: null, tool: 'claude', command: null, ...over });
const labels = (t: TabMenuTab, v: TabMenuVariant, inGroup = false): string[] => tabMenuItems(t, v, inGroup).map((i) => i.label);

describe('tabMenuItems — 가로탭 (pane)', () => {
  it('a running AI CLI tab: folder, path, name, note, info, model, pin, 세션 닫기, 탭 닫기', () => {
    expect(labels(tab(), 'pane')).toEqual(['폴더 열기', '경로 복사', '이름 변경', '메모 쓰기…', '정보 보기…', '이 CLI 기본모델 변경…', '고정', '세션 닫기', '탭 닫기']);
  });

  it('a note changes the note item, a pin the pin item', () => {
    expect(labels(tab({ tabNote: 'x', pinnedAt: 3 }), 'pane'))
      .toEqual(['폴더 열기', '경로 복사', '이름 변경', '메모 보기·고치기…', '정보 보기…', '이 CLI 기본모델 변경…', '고정 해제', '세션 닫기', '탭 닫기']);
    expect(tabMenuItems(tab({ pinnedAt: 3 }), 'pane').map((i) => i.action)).toContain('unpin');
    expect(tabMenuItems(tab(), 'pane').map((i) => i.action)).toContain('pin');
  });

  it('a tab with no process (closed) has no 세션 닫기', () => {
    expect(labels(tab({ status: 'orphaned' }), 'pane'))
      .toEqual(['폴더 열기', '경로 복사', '이름 변경', '메모 쓰기…', '정보 보기…', '이 CLI 기본모델 변경…', '고정', '탭 닫기']);
    expect(labels(tab({ status: 'exited' }), 'pane')).not.toContain('세션 닫기');
  });

  it('never offers what only the 세로탭 has', () => {
    const all = tabMenuItems(tab(), 'pane', true).map((i) => i.action);
    for (const a of ['restart', 'place', 'unassign'] as const) expect(all).not.toContain(a);
  });
});

describe('tabMenuItems — 세로탭 (group)', () => {
  it('a running AI CLI tab in a group: name, note, info, model, folder, path, move, take out, restart, 세션 닫기, 탭 닫기', () => {
    expect(labels(tab(), 'group', true)).toEqual([
      '이름 변경', '메모 쓰기…', '정보 보기…', '이 CLI 기본모델 변경…', '폴더 열기', '경로 복사', '그룹으로 이동…', '그룹에서 빼기',
      '탭 다시 시작', '세션 닫기', '탭 닫기',
    ]);
  });

  it('a tab outside every group cannot be taken out of one', () => {
    expect(labels(tab(), 'group', false)).not.toContain('그룹에서 빼기');
    expect(labels(tab(), 'group')).toEqual([
      '이름 변경', '메모 쓰기…', '정보 보기…', '이 CLI 기본모델 변경…', '폴더 열기', '경로 복사', '그룹으로 이동…', '탭 다시 시작', '세션 닫기', '탭 닫기',
    ]);
  });

  it('a tab with no process has neither 탭 다시 시작 nor 세션 닫기; a note changes the note item', () => {
    expect(labels(tab({ status: 'orphaned', tabNote: 'x' }), 'group', true)).toEqual([
      '이름 변경', '메모 보기·고치기…', '정보 보기…', '이 CLI 기본모델 변경…', '폴더 열기', '경로 복사', '그룹으로 이동…', '그룹에서 빼기', '탭 닫기',
    ]);
  });

  it('never offers the pin', () => {
    const all = tabMenuItems(tab({ pinnedAt: 3 }), 'group', true).map((i) => i.action);
    expect(all).not.toContain('pin');
    expect(all).not.toContain('unpin');
  });
});

describe('tabMenuItems — 이 CLI 기본모델 변경…', () => {
  const hasModel = (t: TabMenuTab, v: TabMenuVariant): boolean => tabMenuItems(t, v).some((i) => i.action === 'model');

  it('is on the four AI CLI tabs, in both screens, right after 정보 보기…', () => {
    for (const v of ['pane', 'group'] as const) {
      for (const tool of ['claude', 'codex', 'agy', 'opencode'] as const) expect(hasModel(tab({ tool }), v), `${v} ${tool}`).toBe(true);
      const l = labels(tab(), v);
      expect(l[l.indexOf('정보 보기…') + 1]).toBe('이 CLI 기본모델 변경…');
    }
  });

  it('is not on a shell or Cursor tab', () => {
    for (const v of ['pane', 'group'] as const) {
      for (const tool of ['shell', 'cursor'] as const) expect(hasModel(tab({ tool }), v), `${v} ${tool}`).toBe(false);
    }
  });

  it('is not on a tab started by another command; one started as the CLI itself has it', () => {
    for (const v of ['pane', 'group'] as const) {
      expect(hasModel(tab({ command: 'D:\\tools\\my-claude.cmd' }), v)).toBe(false);
      expect(hasModel(tab({ tool: 'codex', command: 'claude' }), v)).toBe(false);
      expect(hasModel(tab({ tool: 'codex', command: 'codex' }), v)).toBe(true);
      expect(hasModel(tab({ command: '' }), v)).toBe(true);
      // The daemon compares without case (tabModelApplies): so does the menu.
      expect(hasModel(tab({ command: 'Claude' }), v)).toBe(true);
      expect(hasModel(tab({ tool: 'codex', command: 'CODEX' }), v)).toBe(true);
      expect(hasModel(tab({ tool: 'codex', command: 'Claude' }), v)).toBe(false);
    }
  });

  it('is on a tab with no process too (the choice is kept for its next start)', () => {
    for (const status of ['orphaned', 'exited'] as const) expect(hasModel(tab({ status }), 'pane')).toBe(true);
  });
});

describe('tabMenuItems — both', () => {
  it('only 탭 닫기 is marked dangerous', () => {
    for (const v of ['pane', 'group'] as const) {
      const danger = tabMenuItems(tab(), v, true).filter((i) => i.danger).map((i) => i.label);
      expect(danger).toEqual(['탭 닫기']);
    }
  });

  it('every entry of a screen’s order can show up (no dead entries)', () => {
    for (const v of ['pane', 'group'] as const) {
      const shown = tabMenuItems(tab(), v, true).map((i) => (i.action === 'unpin' ? 'pin' : i.action));
      expect(shown).toEqual([...TAB_MENU_VARIANTS[v].order]);
    }
  });
});

describe('screen habits kept apart', () => {
  it('the rename field starts with the tool id on the 가로탭 and its label on the 세로탭', () => {
    expect(TAB_MENU_VARIANTS.pane.nameOf({ tabLabel: null, tool: 'claude' })).toBe('claude');
    expect(TAB_MENU_VARIANTS.group.nameOf({ tabLabel: null, tool: 'claude' })).toBe('Claude');
    expect(TAB_MENU_VARIANTS.pane.nameOf({ tabLabel: '내 탭', tool: 'claude' })).toBe('내 탭');
    expect(TAB_MENU_VARIANTS.group.nameOf({ tabLabel: '내 탭', tool: 'claude' })).toBe('내 탭');
  });

  it('a failure straight from the menu is named on the 가로탭, 작업 실패 on the 세로탭; after a question both name it', () => {
    const e = new Error('boom');
    expect(menuFailText('pane', '폴더 열기', e, true)).toBe('폴더 열기 실패: boom');
    expect(menuFailText('group', '폴더 열기', e, true)).toBe('작업 실패: boom');
    expect(menuFailText('pane', '탭 닫기', e, false)).toBe('탭 닫기 실패: boom');
    expect(menuFailText('group', '탭 닫기', e, false)).toBe('탭 닫기 실패: boom');
    expect(menuFailText('pane', '세션 닫기', 'plain', true)).toBe('세션 닫기 실패: plain');
  });
});

describe('menuBelowButton', () => {
  it('puts the menu’s right edge on the button’s, a gap below it', () => {
    expect(menuBelowButton({ right: 600, bottom: 40 }, 440, 4)).toEqual({ x: 160, y: 44 });
    expect(menuBelowButton({ right: 300, bottom: 30 }, 180, 2)).toEqual({ x: 120, y: 32 });
  });

  it('stays 8px inside the left edge', () => {
    expect(menuBelowButton({ right: 100, bottom: 10 }, 440, 4)).toEqual({ x: 8, y: 14 });
  });
});
