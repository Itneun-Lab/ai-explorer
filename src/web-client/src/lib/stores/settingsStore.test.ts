import { describe, expect, it, vi } from 'vitest';
import { SettingsStore, visibleStandbyToSend } from './settingsStore.svelte';
import type { HttpClient } from '../api/httpClient';
import { isRetiredTool, setRetiredTools } from '../constants';

function fakeClient(initial: { dataPath: string; layoutMode?: 'four' | 'two' | 'single'; yoloMode?: boolean; dataPathConfirmed?: boolean; onboardingDone?: boolean }) {
  return {
    getSettings: vi.fn().mockResolvedValue(initial),
    updateSettings: vi.fn().mockResolvedValue(undefined),
  } as unknown as HttpClient;
}

describe('SettingsStore', () => {
  it('firstRun is true when the data folder has not been confirmed', async () => {
    const store = new SettingsStore(fakeClient({ dataPath: '/d', layoutMode: 'four' }));
    await store.load();
    expect(store.firstRun).toBe(true); // dataPathConfirmed defaults false → picker
  });

  it('firstRun is true when layoutMode is not set (even if confirmed)', async () => {
    const store = new SettingsStore(fakeClient({ dataPath: '/d', dataPathConfirmed: true }));
    await store.load();
    expect(store.firstRun).toBe(true);
  });

  it('firstRun is false once dataPathConfirmed and layoutMode are present', async () => {
    const store = new SettingsStore(fakeClient({ dataPath: '/d', layoutMode: 'four', dataPathConfirmed: true }));
    await store.load();
    expect(store.firstRun).toBe(false);
  });

  it('firstRun is true while a fresh install has not finished the setup guide', async () => {
    const store = new SettingsStore(fakeClient({ dataPath: '/d', layoutMode: 'four', dataPathConfirmed: true, onboardingDone: false }));
    await store.load();
    expect(store.firstRun).toBe(true);
  });

  // 기존 사용자 보호: a snapshot without the flag must never start the guide.
  it('a missing onboardingDone reads as done (existing user)', async () => {
    const store = new SettingsStore(fakeClient({ dataPath: '/d', layoutMode: 'four', dataPathConfirmed: true }));
    await store.load();
    expect(store.onboardingDone).toBe(true);
    expect(store.firstRun).toBe(false);
  });

  it('a failed settings load never starts the first-run guide', async () => {
    const client = { getSettings: vi.fn().mockRejectedValue(new Error('offline')), updateSettings: vi.fn() } as unknown as HttpClient;
    const store = new SettingsStore(client);
    await expect(store.load()).rejects.toThrow('offline');
    expect(store.firstRun).toBe(false);
  });

  it('an AI-only install: no cmd pane by default, and the tools are hidden', async () => {
    try {
      const client = { getSettings: vi.fn().mockResolvedValue({
        dataPath: '/d', retiredTools: ['shell', 'cursor', 'opencode'],
        paneAssignments: { 'pane-top-left': 'codex', 'pane-bottom-right': 'shell' },
      }), updateSettings: vi.fn().mockResolvedValue(undefined) } as unknown as HttpClient;
      const store = new SettingsStore(client);
      await store.load();
      expect(store.paneAssignments['pane-bottom-right']).toBeUndefined();
      expect(store.paneAssignments['pane-top-left']).toBe('codex');
      expect(isRetiredTool('shell')).toBe(true);
      await store.update({ paneAssignments: { 'pane-top-left': 'claude' } });
      expect(store.paneAssignments['pane-bottom-right']).toBeUndefined();
    } finally { setRetiredTools([]); }
  });

  // 기존 사용자는 영향이 없어야 한다.
  it('an existing install keeps its cmd pane (saved or by default)', async () => {
    const store = new SettingsStore(fakeClient({ dataPath: '/d' }));
    await store.load();
    expect(store.paneAssignments['pane-bottom-right']).toBe('shell');
    expect(isRetiredTool('shell')).toBe(false);
  });

  it('update merges and calls API', async () => {
    const client = fakeClient({ dataPath: '/d' });
    const store = new SettingsStore(client);
    await store.load();
    await store.update({ layoutMode: 'two' });
    expect(store.layoutMode).toBe('two');
    expect(client.updateSettings).toHaveBeenCalledWith({ layoutMode: 'two' });
  });

  describe('paneMode', () => {
    it('defaults to cli when the server snapshot omits it (기존 사용자 무변화)', async () => {
      const store = new SettingsStore(fakeClient({ dataPath: '/d' }));
      await store.load();
      expect(store.paneMode).toBe('cli');
    });

    it('loads paneMode:free from the server snapshot when present', async () => {
      const client = {
        getSettings: vi.fn().mockResolvedValue({ dataPath: '/d', paneMode: 'free' }),
        updateSettings: vi.fn().mockResolvedValue(undefined),
      } as unknown as HttpClient;
      const store = new SettingsStore(client);
      await store.load();
      expect(store.paneMode).toBe('free');
    });

    it('update({ paneMode: "free" }) propagates to local state and the API', async () => {
      const client = fakeClient({ dataPath: '/d' });
      const store = new SettingsStore(client);
      await store.load();
      await store.update({ paneMode: 'free' });
      expect(store.paneMode).toBe('free');
      expect(client.updateSettings).toHaveBeenCalledWith({ paneMode: 'free' });
    });
  });

  describe('cursorBlink', () => {
    // Default off — codex/claude/agy all run their own cursor signalling
    // (spinners, prompt highlights) and the xterm 500ms blink timer mostly
    // adds noise on top. Users who want the blink can opt in via Settings.
    it('defaults to false when server snapshot omits cursorBlink', async () => {
      const store = new SettingsStore(fakeClient({ dataPath: '/d' }));
      await store.load();
      expect(store.cursorBlink).toBe(false);
    });

    it('loads cursorBlink:true from the server snapshot when present', async () => {
      const client = {
        getSettings: vi.fn().mockResolvedValue({ dataPath: '/d', cursorBlink: true }),
        updateSettings: vi.fn().mockResolvedValue(undefined),
      } as unknown as HttpClient;
      const store = new SettingsStore(client);
      await store.load();
      expect(store.cursorBlink).toBe(true);
    });

    it('update({ cursorBlink: true }) propagates to local state and the API', async () => {
      const client = fakeClient({ dataPath: '/d' });
      const store = new SettingsStore(client);
      await store.load();
      await store.update({ cursorBlink: true });
      expect(store.cursorBlink).toBe(true);
      expect(client.updateSettings).toHaveBeenCalledWith({ cursorBlink: true });
    });
  });
});

describe('SettingsStore — the one-time CLI update notice', () => {
  const withNotice = () => ({
    getSettings: vi.fn().mockResolvedValue({ dataPath: '/d', layoutMode: 'four', dataPathConfirmed: true, cliUpdateNotice: { tools: ['codex'] } }),
    updateSettings: vi.fn().mockResolvedValue(undefined),
  } as unknown as HttpClient);

  it('shows what the daemon sent, and drops it once answered', async () => {
    const store = new SettingsStore(withNotice());
    await store.load();
    expect(store.cliUpdateNotice).toEqual({ tools: ['codex'] });
    await store.update({ autoUpdateCli: true, cliUpdateNoticeSeen: true });
    expect(store.cliUpdateNotice).toBeNull();
  });

  it('follows the daemon’s answer about the notice when it gives one', async () => {
    const client = withNotice();
    (client.updateSettings as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ ok: true, cliUpdateNotice: { tools: ['codex'] } })
      .mockResolvedValueOnce({ ok: true, cliUpdateNotice: null });
    const store = new SettingsStore(client);
    await store.load();
    // The daemon still has it pending, whatever the patch looked like.
    await store.update({ autoUpdateCli: false });
    expect(store.cliUpdateNotice).toEqual({ tools: ['codex'] });
    // …and answered elsewhere: gone here too, on any save.
    await store.update({ paneMode: 'free' });
    expect(store.cliUpdateNotice).toBeNull();
  });

  it('keeps the notice (to answer again) when the save fails', async () => {
    const client = withNotice();
    (client.updateSettings as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('HTTP 500'));
    const store = new SettingsStore(client);
    await store.load();
    await expect(store.update({ autoUpdateCli: false, cliUpdateNoticeSeen: true })).rejects.toThrow('HTTP 500');
    expect([store.cliUpdateNotice, store.autoUpdateCli]).toEqual([{ tools: ['codex'] }, true]);
  });

  it('switching 자동 업데이트 answers it; saving it unchanged does not', async () => {
    const store = new SettingsStore(withNotice());
    await store.load();
    await store.update({ autoUpdateCli: true, paneMode: 'free' });
    expect(store.cliUpdateNotice).toEqual({ tools: ['codex'] });
    await store.update({ autoUpdateCli: false });
    expect(store.cliUpdateNotice).toBeNull();
  });
});

describe('visibleStandbyToSend (설정 › 적용)', () => {
  it('turning 유휴 탭 자동 종료 on sends what the switch and the confirm text show', () => {
    expect(visibleStandbyToSend({ enabled: true, wasEnabled: false, visible: false, shown: false })).toBe(false);
    expect(visibleStandbyToSend({ enabled: true, wasEnabled: false, visible: true, shown: true })).toBe(true);
  });

  it('with it staying on, only a change is sent (an unrelated 적용 answers nothing)', () => {
    expect(visibleStandbyToSend({ enabled: true, wasEnabled: true, visible: false, shown: false })).toBeUndefined();
    expect(visibleStandbyToSend({ enabled: true, wasEnabled: true, visible: true, shown: false })).toBe(true);
    expect(visibleStandbyToSend({ enabled: true, wasEnabled: true, visible: false, shown: true })).toBe(false);
  });

  it('never while it is (being turned) off', () => {
    expect(visibleStandbyToSend({ enabled: false, wasEnabled: true, visible: true, shown: false })).toBeUndefined();
    expect(visibleStandbyToSend({ enabled: false, wasEnabled: false, visible: false, shown: true })).toBeUndefined();
  });
});

describe('SettingsStore — the one-time 유휴 탭 자동 종료 notice', () => {
  const clientWith = (snap: Record<string, unknown>) => ({
    getSettings: vi.fn().mockResolvedValue({ dataPath: '/d', layoutMode: 'four', dataPathConfirmed: true, ...snap }),
    updateSettings: vi.fn().mockResolvedValue({ ok: true, cliUpdateNotice: null }),
  } as unknown as HttpClient);

  it('is due for someone who had 유휴 탭 자동 종료 on, from a config before the notice', async () => {
    const store = new SettingsStore(clientWith({ idleSuspendEnabled: true }));
    expect(store.standbyNoticeDue).toBe(false); // not before load
    await store.load();
    expect(store.standbyNoticeDue).toBe(true);
  });

  it('is not due with it off, once seen, or on a first run', async () => {
    const off = new SettingsStore(clientWith({}));
    await off.load();
    expect(off.standbyNoticeDue).toBe(false);
    const seen = new SettingsStore(clientWith({ idleSuspendEnabled: true, standbyNoticeSeen: true, standbyVisibleNoticeSeen: true }));
    await seen.load();
    expect(seen.standbyNoticeDue).toBe(false);
    const fresh = new SettingsStore(clientWith({ idleSuspendEnabled: true, onboardingDone: false }));
    await fresh.load();
    expect(fresh.standbyNoticeDue).toBe(false);
  });

  it('확인 and 끄기 both end it', async () => {
    const ok = new SettingsStore(clientWith({ idleSuspendEnabled: true }));
    await ok.load();
    await ok.update({ standbyNoticeSeen: true, standbyVisibleNoticeSeen: true });
    expect([ok.standbyNoticeDue, ok.idleSuspendEnabled]).toEqual([false, true]);
    const off = new SettingsStore(clientWith({ idleSuspendEnabled: true }));
    await off.load();
    await off.update({ idleSuspendEnabled: false, standbyNoticeSeen: true, standbyVisibleNoticeSeen: true });
    expect([off.standbyNoticeDue, off.idleSuspendEnabled, off.standbyNoticeSeen]).toEqual([false, false, true]);
  });

  it('turning it on here counts as seen, so it never shows to the one who chose it', async () => {
    const store = new SettingsStore(clientWith({}));
    await store.load();
    await store.update({ idleSuspendEnabled: true });
    expect([store.idleSuspendEnabled, store.standbyNoticeDue]).toEqual([true, false]);
  });

  it('is due again for the later change (visible tabs are closed too), until answered', async () => {
    const earlier = new SettingsStore(clientWith({ idleSuspendEnabled: true, standbyNoticeSeen: true }));
    await earlier.load();
    expect(earlier.standbyNoticeDue).toBe(true);
    await earlier.update({ standbyNoticeSeen: true, standbyVisibleNoticeSeen: true });
    expect(earlier.standbyNoticeDue).toBe(false);
    const both = new SettingsStore(clientWith({ idleSuspendEnabled: true, standbyNoticeSeen: true, standbyVisibleNoticeSeen: true }));
    await both.load();
    expect(both.standbyNoticeDue).toBe(false);
    const on = new SettingsStore(clientWith({}));
    await on.load();
    await on.update({ idleSuspendEnabled: true });
    expect([on.standbyNoticeSeen, on.standbyVisibleNoticeSeen, on.standbyNoticeDue]).toEqual([true, true, false]);
  });

  it('보고 있는 탭도 닫기: unset until chosen, and the toggle shows what applies', async () => {
    const before = new SettingsStore(clientWith({ idleSuspendEnabled: true, standbyNoticeSeen: true }));
    await before.load();
    // Not chosen with it on: tabs on screen are left alone, so it shows off.
    expect([before.idleSuspendVisible, before.visibleStandbyShown]).toEqual([null, false]);
    const off = new SettingsStore(clientWith({}));
    await off.load();
    // Not chosen with it off: turning it on would choose it, so it shows on.
    expect([off.idleSuspendVisible, off.visibleStandbyShown]).toEqual([null, true]);
    const chosen = new SettingsStore(clientWith({ idleSuspendEnabled: true, idleSuspendVisible: false }));
    await chosen.load();
    expect([chosen.idleSuspendVisible, chosen.visibleStandbyShown]).toEqual([false, false]);
  });

  it('choosing it either way answers the notice', async () => {
    for (const choice of [true, false]) {
      const store = new SettingsStore(clientWith({ idleSuspendEnabled: true, standbyNoticeSeen: true }));
      await store.load();
      expect(store.standbyNoticeDue).toBe(true);
      await store.update({ idleSuspendVisible: choice });
      expect([store.idleSuspendVisible, store.standbyNoticeDue]).toEqual([choice, false]);
    }
  });

  it('turning it on here: on screen too when unset, an earlier choice kept (as the daemon)', async () => {
    const fresh = new SettingsStore(clientWith({}));
    await fresh.load();
    await fresh.update({ idleSuspendEnabled: true });
    expect(fresh.idleSuspendVisible).toBe(true);
    const kept = new SettingsStore(clientWith({ idleSuspendVisible: false }));
    await kept.load();
    await kept.update({ idleSuspendEnabled: true });
    expect(kept.idleSuspendVisible).toBe(false);
    const unchecked = new SettingsStore(clientWith({}));
    await unchecked.load();
    await unchecked.update({ idleSuspendEnabled: true, idleSuspendVisible: false });
    expect(unchecked.idleSuspendVisible).toBe(false);
    const other = new SettingsStore(clientWith({ idleSuspendEnabled: true }));
    await other.load();
    await other.update({ idleSuspendMinutes: 5 });
    expect([other.idleSuspendVisible, other.standbyNoticeDue]).toEqual([null, true]);
  });

  it('a config from before either notice: choosing answers both', async () => {
    const store = new SettingsStore(clientWith({ idleSuspendEnabled: true }));
    await store.load();
    expect(store.standbyNoticeDue).toBe(true);
    await store.update({ idleSuspendVisible: false });
    expect([store.standbyNoticeSeen, store.standbyVisibleNoticeSeen, store.standbyNoticeDue]).toEqual([true, true, false]);
  });

  it('once seen stays seen, whatever the same save carries', async () => {
    const store = new SettingsStore(clientWith({}));
    await store.load();
    await store.update({ idleSuspendEnabled: true, standbyNoticeSeen: false, standbyVisibleNoticeSeen: false });
    expect([store.standbyNoticeSeen, store.standbyVisibleNoticeSeen]).toEqual([true, true]);
  });

  it('reads an unknown 세션 닫는 방식 (a hand-edited config) as 자동, as the daemon runs it', async () => {
    const odd = new SettingsStore(clientWith({ idleSuspendMode: 'x' }));
    await odd.load();
    expect(odd.idleSuspendMode).toBe('auto');
    const confirm = new SettingsStore(clientWith({ idleSuspendMode: 'confirm' }));
    await confirm.load();
    expect(confirm.idleSuspendMode).toBe('confirm');
  });

  it('stays (to answer again) when the save fails', async () => {
    const client = clientWith({ idleSuspendEnabled: true });
    (client.updateSettings as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('HTTP 500'));
    const store = new SettingsStore(client);
    await store.load();
    await expect(store.update({ standbyNoticeSeen: true, standbyVisibleNoticeSeen: true })).rejects.toThrow('HTTP 500');
    expect(store.standbyNoticeDue).toBe(true);
  });
});
