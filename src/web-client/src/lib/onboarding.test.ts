import { describe, expect, it } from 'vitest';
import {
  describeChanges, fitPaneAssignments, hasDuplicatePane, samePath, screenValuesToSave, shownValues,
  type OnboardingValues, type ScreenValues,
} from './onboarding';

describe('fitPaneAssignments', () => {
  const defaults = {
    'pane-top-left': 'codex', 'pane-top-right': 'claude', 'pane-bottom-left': 'agy', 'pane-bottom-right': 'shell',
  } as const;

  it('keeps installed CLIs and the shell', () => {
    expect(fitPaneAssignments(defaults, ['claude', 'codex', 'agy'])).toEqual(defaults);
  });

  it('replaces a missing CLI with an installed one no other pane uses', () => {
    const a = { 'pane-top-left': 'codex', 'pane-top-right': 'claude', 'pane-bottom-left': 'shell' } as const;
    expect(fitPaneAssignments(a, ['claude', 'agy'])).toEqual({
      'pane-top-left': 'agy', 'pane-top-right': 'claude', 'pane-bottom-left': 'shell',
    });
  });

  it('never picks a hidden CLI (OpenCode) but keeps one already set', () => {
    expect(fitPaneAssignments(defaults, ['claude', 'opencode'])).toEqual({
      'pane-top-right': 'claude', 'pane-bottom-right': 'shell',
    });
    const a = { 'pane-top-left': 'opencode', 'pane-top-right': 'claude' } as const;
    expect(fitPaneAssignments(a, ['claude', 'opencode'])).toEqual(a);
  });

  it('never assigns one CLI to two panes (Settings would refuse to save)', () => {
    const r = fitPaneAssignments(defaults, ['claude']);
    expect(r).toEqual({ 'pane-top-right': 'claude', 'pane-bottom-right': 'shell' });
    expect(hasDuplicatePane(r, 'four')).toBe(false);
  });

  it('leaves everything as is when nothing is installed', () => {
    expect(fitPaneAssignments(defaults, [])).toEqual(defaults);
  });
});

describe('hasDuplicatePane', () => {
  it('only looks at the panes the layout shows', () => {
    const a = { 'pane-top-left': 'claude', 'pane-top-right': 'codex', 'pane-bottom-left': 'claude' } as const;
    expect(hasDuplicatePane(a, 'four')).toBe(true);
    expect(hasDuplicatePane(a, 'two')).toBe(false);
  });
});

describe('samePath', () => {
  it('ignores case, slash direction and a trailing slash', () => {
    expect(samePath('D:\\Data\\', 'd:/data')).toBe(true);
    expect(samePath('D:\\Data', 'D:\\Data2')).toBe(false);
  });
});

describe('describeChanges', () => {
  const base: OnboardingValues = {
    dataPath: 'D:\\Data', screenStyle: 'panes', groupRailCollapsed: false, layoutMode: 'four', paneMode: 'cli', tabStyle: 'tabs',
    paneAssignments: { 'pane-top-left': 'codex' }, yolo: { claude: false },
    autoUpdateCli: true, autoRestore: true, runAsAdmin: false,
  };

  it('reports nothing when only reviewed', () => {
    expect(describeChanges(base, { ...base, dataPath: 'd:/data/' })).toEqual([]);
  });

  it('lists each change, data folder first', () => {
    const r = describeChanges(base, {
      ...base, dataPath: 'E:\\New', layoutMode: 'two', yolo: { claude: true }, runAsAdmin: true,
    });
    expect(r[0]).toBe('데이터 폴더: D:\\Data → E:\\New');
    expect(r).toContain('화면 분할: 4분할 → 2분할');
    expect(r).toContain('Claude YOLO 모드: 꺼짐 → 켜짐');
    expect(r).toContain('관리자 권한으로 실행: 꺼짐 → 켜짐');
  });

  it('lists the screen style and the folded rail', () => {
    const r = describeChanges(base, { ...base, screenStyle: 'groups', groupRailCollapsed: true });
    expect(r).toEqual(['화면 구성: 영역별 탭 → 세로탭 그룹', '세로탭 접어 두기: 꺼짐 → 켜짐']);
  });
});

describe('shownValues', () => {
  const base: OnboardingValues = {
    dataPath: 'D:\\Data', screenStyle: 'panes', groupRailCollapsed: false, layoutMode: 'four', paneMode: 'cli', tabStyle: 'tabs',
    paneAssignments: {}, yolo: {}, autoUpdateCli: true, autoRestore: true, runAsAdmin: false,
  };

  it('keeps the old 세로탭 접기 when 영역별 탭 is chosen (it is hidden then)', () => {
    const v = shownValues(base, { ...base, groupRailCollapsed: true, layoutMode: 'two' });
    expect(v.groupRailCollapsed).toBe(false);
    expect(v.layoutMode).toBe('two');
    expect(describeChanges(base, v)).toEqual(['화면 분할: 4분할 → 2분할']);
  });

  it('keeps the old 화면 분할 and 탭 표시 when 세로탭 그룹 is chosen', () => {
    const v = shownValues(base, { ...base, screenStyle: 'groups', groupRailCollapsed: true, layoutMode: 'single', tabStyle: 'list' });
    expect(v).toEqual({ ...base, screenStyle: 'groups', groupRailCollapsed: true });
  });
});

describe('hasDuplicatePane with 세로탭 그룹', () => {
  it('allows one CLI in several slots — a group screen never looks a pane up by CLI', () => {
    const a = { 'pane-top-left': 'claude', 'pane-top-right': 'claude' } as const;
    expect(hasDuplicatePane(a, 'two')).toBe(true);
    expect(hasDuplicatePane(a, 'two', 'groups')).toBe(false);
  });
});

describe('screenValuesToSave (Settings › 화면)', () => {
  const stored: ScreenValues = {
    screenStyle: 'groups', paneMode: 'cli', layoutMode: 'four', tabStyle: 'tabs',
    paneAssignments: { 'pane-top-left': 'codex' },
  };

  it('saves what 영역별 탭 + CLI 모드 shows as chosen', () => {
    const local: ScreenValues = {
      screenStyle: 'panes', paneMode: 'cli', layoutMode: 'two', tabStyle: 'list',
      paneAssignments: { 'pane-top-left': 'claude' },
    };
    expect(screenValuesToSave(stored, local)).toEqual(local);
  });

  it('keeps the stored 화면 분할 and 탭 표시 under 세로탭 그룹 (hidden there)', () => {
    const local: ScreenValues = { ...stored, layoutMode: 'single', tabStyle: 'auto' };
    expect(screenValuesToSave(stored, local)).toEqual(stored);
  });

  it('keeps the stored 페인별 CLI under Free 모드 (hidden there)', () => {
    const local: ScreenValues = {
      ...stored, screenStyle: 'panes', paneMode: 'free', layoutMode: 'two',
      paneAssignments: { 'pane-top-left': 'agy' },
    };
    expect(screenValuesToSave(stored, local)).toEqual({ ...local, paneAssignments: stored.paneAssignments });
  });
});
