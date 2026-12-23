import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { UpdateView } from '../../../../electron/shared/updateView';
import UpdateBanner from './UpdateBanner.svelte';
import { appUpdateStore } from '../stores/appUpdateStore.svelte';
import { workStateStore } from '../stores/workStateStore.svelte';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;
const installUpdate = vi.fn(async () => true);
const view = (over: Partial<UpdateView>): UpdateView => ({
  phase: 'ready', version: '3.5.79', pageUrl: 'https://example.test/', onNextStart: true, restored: true, updatedTo: null, ...over,
});
const show = (v: UpdateView): void => { appUpdateStore.view = v; flushSync(); };
const button = (label: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
const press = (label: string): void => { button(label)!.click(); flushSync(); };
const text = (): string => document.body.textContent ?? '';

beforeEach(() => {
  document.body.innerHTML = '';
  sessionStorage.clear();
  installUpdate.mockClear();
  (globalThis as { aiExplorerHost?: unknown }).aiExplorerHost = { app: { installUpdate } };
  appUpdateStore.view = null;
  appUpdateStore.reopenBanner();
  workStateStore.apply({ full: true, items: [] });
  mounted = mount(UpdateBanner, { target: document.body });
});
afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  delete (globalThis as { aiExplorerHost?: unknown }).aiExplorerHost;
});

describe('UpdateBanner', () => {
  it('shows nothing while there is nothing to install', () => {
    show(view({ phase: 'none' }));
    show(view({ phase: 'downloading' }));
    expect(document.querySelector('[data-testid="update-banner"]')).toBeNull();
  });

  it('installs only after the user confirms', () => {
    show(view({}));
    expect(text()).toContain('다음에 앱을 켤 때 설치합니다');
    press('지금 업데이트');
    expect(installUpdate).not.toHaveBeenCalled();
    expect(text()).not.toContain('작업 중이거나');
    press('취소');
    expect(installUpdate).not.toHaveBeenCalled();
    press('지금 업데이트');
    press('업데이트');
    expect(installUpdate).toHaveBeenCalledTimes(1);
  });

  it('says how many tabs would be cut off', () => {
    workStateStore.apply({ full: true, items: [
      { id: 'a', state: 'working', since: 1 }, { id: 'b', state: 'input', since: 1 },
      { id: 'c', state: 'done', since: 1, background: 1 }, { id: 'd', state: 'done', since: 1 },
    ] });
    show(view({}));
    press('지금 업데이트');
    expect(text()).toContain('탭이 3개 있습니다');
  });

  it('stays closed for that version, and comes back for the next', () => {
    show(view({}));
    press('닫기');
    expect(document.querySelector('[data-testid="update-banner"]')).toBeNull();
    show(view({ version: '3.5.80' }));
    expect(text()).toContain('3.5.80');
  });

  it('a failed install can be tried again; a copied folder only gets the page', () => {
    show(view({ phase: 'failed', restored: false }));
    expect(text()).toContain('완전히 되돌리지 못했을 수 있습니다');
    expect(button('다시 시도')).toBeDefined();
    show(view({ phase: 'page' }));
    expect(button('지금 업데이트')).toBeUndefined();
    expect(button('내려받기 페이지')).toBeDefined();
  });
});
