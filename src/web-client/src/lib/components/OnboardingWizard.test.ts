import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import OnboardingWizard from './OnboardingWizard.svelte';
import { HttpClient } from '../api/httpClient';
import { settingsStore } from '../stores/settingsStore.svelte';
import { toolAvailabilityStore } from '../stores/toolAvailabilityStore.svelte';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

const settle = async (): Promise<void> => { await new Promise((r) => setTimeout(r, 0)); flushSync(); };
const text = (): string => document.body.textContent ?? '';
const railCheckbox = (): HTMLInputElement | null =>
  [...document.querySelectorAll('label')].find((l) => l.textContent?.includes('세로탭 접어 두기'))?.querySelector('input') ?? null;
async function press(label: string): Promise<void> {
  const b = [...document.querySelectorAll('button')].find((x) => x.textContent?.trim().startsWith(label));
  if (!b) throw new Error(`단추 없음: ${label}`);
  b.click();
  await settle();
}

beforeEach(() => {
  document.body.innerHTML = '';
  vi.spyOn(HttpClient.prototype, 'getToolAvailability').mockResolvedValue({ claude: true, codex: false, agy: false, opencode: false } as never);
  vi.spyOn(HttpClient.prototype, 'getToolPrereqs').mockResolvedValue({ npm: true, nodeVersion: 'v24.0.0' } as never);
  vi.spyOn(HttpClient.prototype, 'getToolVersions').mockResolvedValue([]);
  vi.spyOn(toolAvailabilityStore, 'refresh').mockResolvedValue(undefined as never);
  settingsStore.dataPath = 'D:\\Data';
  settingsStore.screenStyle = 'panes';
  settingsStore.groupRailCollapsed = false;
});

afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  settingsStore.screenStyle = 'panes';
  settingsStore.groupRailCollapsed = false;
  vi.restoreAllMocks();
});

async function openAtLayout(mode: 'first' | 'revisit', onComplete = (): void => {}): Promise<void> {
  mounted = mount(OnboardingWizard, { target: document.body, props: { mode, onComplete } });
  flushSync();
  await press('다음'); // 데이터 폴더
  await settle();
  await press('다음'); // CLI 설치
}

describe('OnboardingWizard: 세로탭 그룹', () => {
  it('first run: the rail always starts shown — no folding choice to tick by mistake', async () => {
    const update = vi.spyOn(settingsStore, 'update').mockResolvedValue({} as never);
    const done = vi.fn();
    await openAtLayout('first', done);
    await press('세로탭 그룹');
    expect(railCheckbox()).toBeNull();
    expect(text()).toContain('세로탭은 왼쪽에 항상 표시됩니다');
    await press('다음');
    await press('다음');
    await press('시작하기');
    expect(done).toHaveBeenCalledOnce();
    expect(update.mock.calls.at(-1)![0]).toMatchObject({ screenStyle: 'groups', groupRailCollapsed: false, onboardingDone: true });
  });

  it('reopened from Settings: folding can still be chosen, starting from the current value', async () => {
    settingsStore.screenStyle = 'groups';
    settingsStore.groupRailCollapsed = true;
    await openAtLayout('revisit');
    expect(railCheckbox()?.checked).toBe(true);
  });
});
