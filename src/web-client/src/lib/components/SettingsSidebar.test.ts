import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import SettingsSidebar from './SettingsSidebar.svelte';
import { settingsStore } from '../stores/settingsStore.svelte';
import { toolVersionsStore } from '../stores/toolVersionsStore.svelte';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

const click = (el: Element | undefined): void => { (el as HTMLElement).click(); flushSync(); };
const navButton = (label: string): HTMLElement | undefined =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
const cliTab = (label: string): HTMLElement | undefined =>
  [...document.querySelectorAll('.cli-set-tab')].find((b) => b.textContent?.includes(label)) as HTMLElement | undefined;
const korean = (): HTMLInputElement | null => document.querySelector('[data-testid="cli-korean"]');
const saveButton = (): HTMLElement | undefined =>
  (document.querySelector('.save-bar .primary') as HTMLElement | null) ?? undefined;

beforeEach(() => {
  document.body.innerHTML = '';
  settingsStore.dataPath = 'C:\\data';
  mounted = mount(SettingsSidebar, { target: document.body, props: { onClose: vi.fn(), onLayoutChange: vi.fn() } });
  flushSync();
  click(navButton('CLI 설정'));
});

afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  vi.restoreAllMocks();
});

describe('SettingsSidebar — 한국어로 답하기', () => {
  it('shows for Claude and Codex only', () => {
    for (const [label, shown] of [['Claude', true], ['Codex', true], ['Antigravity', false]] as const) {
      const tab = cliTab(label);
      if (!tab) continue; // a CLI this build doesn't list
      click(tab);
      expect(korean() !== null, label).toBe(shown);
    }
    expect(cliTab('Claude')).toBeDefined();
    expect(cliTab('Codex')).toBeDefined();
  });

  it('saves cliOptions.<tool>.korean', async () => {
    const update = vi.spyOn(settingsStore, 'update').mockResolvedValue(undefined as never);
    click(cliTab('Claude'));
    expect(korean()!.checked).toBe(false);
    korean()!.click(); flushSync();
    click(cliTab('Codex'));
    expect(korean()!.checked).toBe(false);
    korean()!.click(); flushSync();
    click(saveButton());
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    const opts = update.mock.calls[0]![0].cliOptions!;
    expect(opts.claude?.korean).toBe(true);
    expect(opts.codex?.korean).toBe(true);
    expect(opts.agy?.korean).toBeUndefined();
  });

  it('leaves the key out when it is off (existing configs stay as they were)', async () => {
    const update = vi.spyOn(settingsStore, 'update').mockResolvedValue(undefined as never);
    click(saveButton());
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    const opts = update.mock.calls[0]![0].cliOptions!;
    expect('korean' in (opts.claude ?? {})).toBe(false);
    expect('korean' in (opts.codex ?? {})).toBe(false);
  });
});





describe('SettingsSidebar — CLI 상태 신호 사용', () => {
  const signals = (): HTMLInputElement | null => document.querySelector('[data-testid="cli-signals"]');

  it('is one checkbox for all CLIs, on by default, and shows whichever CLI tab is open', () => {
    expect(signals()).not.toBeNull();
    expect(signals()!.checked).toBe(true);
    expect(document.querySelectorAll('[data-testid="cli-signals"]')).toHaveLength(1);
    click(cliTab('Codex'));
    expect(signals()).not.toBeNull();
  });

  it('saves cliSignals: true as it stands', async () => {
    const update = vi.spyOn(settingsStore, 'update').mockResolvedValue(undefined as never);
    click(saveButton());
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]![0].cliSignals).toBe(true);
  });

  it('saves cliSignals: false once switched off', async () => {
    const update = vi.spyOn(settingsStore, 'update').mockResolvedValue(undefined as never);
    signals()!.click(); flushSync();
    expect(signals()!.checked).toBe(false);
    click(saveButton());
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]![0].cliSignals).toBe(false);
  });

  it('starts from what the settings hold', () => {
    if (mounted) { unmount(mounted); mounted = null; }
    document.body.innerHTML = '';
    settingsStore.cliSignals = false;
    try {
      mounted = mount(SettingsSidebar, { target: document.body, props: { onClose: vi.fn(), onLayoutChange: vi.fn() } });
      flushSync();
      click(navButton('CLI 설정'));
      expect(signals()!.checked).toBe(false);
    } finally { settingsStore.cliSignals = true; }
  });
});

describe('SettingsSidebar — 패널의 편집 값은 적용 때 한꺼번에 저장된다', () => {
  const setNumber = (id: string, value: number): void => {
    const input = document.getElementById(id) as HTMLInputElement;
    input.value = String(value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
  };

  it('터미널: 입력한 줄 간격과 켠 스위치가 저장되고, 섹션을 오가도 남는다', async () => {
    const update = vi.spyOn(settingsStore, 'update').mockResolvedValue(undefined as never);
    click(navButton('터미널'));
    setNumber('term-line-height', 1.4);
    const blink = document.querySelector('.toggle-label input') as HTMLInputElement;
    const blinkBefore = blink.checked;
    blink.click(); flushSync();
    click(navButton('일반'));
    click(navButton('터미널'));
    expect((document.getElementById('term-line-height') as HTMLInputElement).value).toBe('1.4');
    click(saveButton());
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    const sent = update.mock.calls[0]![0];
    expect(sent.terminalLineHeight).toBe(1.4);
    expect(sent).not.toHaveProperty('terminalScrollback');
    expect(sent).not.toHaveProperty('terminalWheelSpeed');
    expect(sent).not.toHaveProperty('terminalFontSize');
    expect(sent.cursorBlink).toBe(!blinkBefore);
  });

  it('CLI 설정: 추가 실행 인자가 섹션을 떠났다 와도 남고 저장 때 다듬어 보낸다', async () => {
    const update = vi.spyOn(settingsStore, 'update').mockResolvedValue(undefined as never);
    click(cliTab('Claude'));
    const args = document.getElementById('cli-extra-claude') as HTMLInputElement;
    args.value = ' --model x ';
    args.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    click(navButton('터미널'));
    click(navButton('CLI 설정'));
    expect((document.getElementById('cli-extra-claude') as HTMLInputElement).value).toBe(' --model x ');
    click(saveButton());
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]![0].cliOptions!.claude?.extraArgs).toBe('--model x');
  });

  it('CLI 설정: 셸 문자가 든 인자는 저장하지 않고 그 CLI 탭으로 돌아온다', async () => {
    const update = vi.spyOn(settingsStore, 'update').mockResolvedValue(undefined as never);
    click(cliTab('Codex'));
    const args = document.getElementById('cli-extra-codex') as HTMLInputElement;
    args.value = 'a & b';
    args.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    click(navButton('터미널'));
    click(saveButton());
    flushSync();
    expect(update).not.toHaveBeenCalled();
    expect(document.getElementById('cli-extra-codex')).not.toBeNull();
    expect(document.querySelector('.save-error')?.textContent).toContain('추가 실행 인자');
  });

  it('CLI 버전: 시작 시 자동 업데이트를 바꾸면 그 값만 저장된다', async () => {
    const update = vi.spyOn(settingsStore, 'update').mockResolvedValue(undefined as never);
    click(navButton('CLI 버전'));
    const auto = document.querySelector('.toggle-label input') as HTMLInputElement;
    const before = auto.checked;
    auto.click(); flushSync();
    click(saveButton());
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]![0].autoUpdateCli).toBe(!before);
  });

  it('CLI 버전: 설치 안내 창은 설정 오버레이 밖(body)에 떠서 세션 닫기 제안 카드 위에 온다', () => {
    toolVersionsStore.loaded = true;
    toolVersionsStore.versions = [
      { tool: 'claude', current: null, latest: null, updateAvailable: false, managed: null, path: null },
    ];
    try {
      click(navButton('CLI 버전'));
      click(document.querySelector('.cli-guide-btn') ?? undefined);
      const dialog = document.querySelector('[role="dialog"][aria-label="설치 안내"]');
      expect(dialog).not.toBeNull();
      const settingsOverlay = document.querySelector('.overlay')!;
      expect(settingsOverlay.contains(dialog)).toBe(false);
    } finally {
      toolVersionsStore.versions = [];
      toolVersionsStore.loaded = false;
    }
  });

  it('CLI 버전: 바꾸지 않으면 autoUpdateCli를 보내지 않는다', async () => {
    const update = vi.spyOn(settingsStore, 'update').mockResolvedValue(undefined as never);
    click(navButton('CLI 버전'));
    click(saveButton());
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect('autoUpdateCli' in update.mock.calls[0]![0]).toBe(false);
  });
});
