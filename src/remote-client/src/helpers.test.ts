import { describe, expect, it } from 'vitest';
import { parseRoute, tabHref } from './route';
import { guessDeviceName, isIos } from './device';
import { sectionsOf, STATE_BADGE } from './tabState';
import type { RemoteTab } from './types';

describe('routes', () => {
  it('reads the list and tab routes', () => {
    expect(parseRoute('')).toEqual({ kind: 'list' });
    expect(parseRoute('#/')).toEqual({ kind: 'list' });
    expect(parseRoute('#/tab/abc-1')).toEqual({ kind: 'tab', id: 'abc-1' });
    expect(parseRoute('#/tab/')).toEqual({ kind: 'list' });
    expect(parseRoute('#/tab/%E0%A4%A')).toEqual({ kind: 'list' });
    expect(parseRoute('#/settings')).toEqual({ kind: 'list' });
  });

  it('round-trips an id through the link', () => {
    expect(parseRoute(tabHref('a b/c'))).toEqual({ kind: 'tab', id: 'a b/c' });
  });
});

describe('guessDeviceName', () => {
  const android = 'Mozilla/5.0 (Linux; Android 14; SM-S918N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
  const androidTab = 'Mozilla/5.0 (Linux; Android 14; SM-X910) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  const ipad = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
  const win = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

  it('names phones, tablets and PCs', () => {
    expect(guessDeviceName(android)).toBe('Android 휴대폰');
    expect(guessDeviceName(androidTab)).toBe('Android 태블릿');
    expect(guessDeviceName(iphone)).toBe('iPhone');
    expect(guessDeviceName(ipad, 5)).toBe('iPad');
    expect(guessDeviceName(ipad, 0)).toBe('PC 브라우저');
    expect(guessDeviceName(win)).toBe('PC 브라우저');
  });

  it('tells iOS apart', () => {
    expect(isIos(iphone)).toBe(true);
    expect(isIos(ipad, 5)).toBe(true);
    expect(isIos(android)).toBe(false);
  });
});

const tab = (id: string, group: RemoteTab['group']): RemoteTab => ({
  id, name: id, tool: 'claude', ai: true, group, state: 'idle', canInstruct: true, canKeys: true, canEsc: true, reason: null, workAt: null,
});

describe('sectionsOf', () => {
  it('keeps the given order and groups tabs under their group', () => {
    const g1 = { id: 'g1', name: '앱' };
    const g2 = { id: 'g2', name: '문서' };
    const s = sectionsOf([tab('a', g1), tab('b', g1), tab('c', g2), tab('d', null)]);
    expect(s.map((x) => [x.name, x.tabs.map((t) => t.id)])).toEqual([
      ['앱', ['a', 'b']], ['문서', ['c']], [null, ['d']],
    ]);
  });

  it('is empty for no tabs', () => {
    expect(sectionsOf([])).toEqual([]);
  });
});

describe('STATE_BADGE', () => {
  it('labels every state but idle', () => {
    expect(STATE_BADGE.working?.label).toBe('작업 중');
    expect(STATE_BADGE.done?.label).toBe('✓ 끝남');
    expect(STATE_BADGE.input?.label).toBe('! 확인 필요');
    expect(STATE_BADGE.standby?.label).toBe('대기');
    expect(STATE_BADGE.closed?.label).toBe('닫힘');
    expect(STATE_BADGE.exited?.label).toBe('종료');
    expect(STATE_BADGE.starting?.label).toBe('시작 중');
    expect(STATE_BADGE.idle).toBeNull();
  });
});
