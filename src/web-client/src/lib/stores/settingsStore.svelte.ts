import { HttpClient } from '../api/httpClient';
import {
  PANE_TO_FOUR_SLOT, defaultPaneAssignments, isRetiredTool, setRetiredTools,
  type LayoutMode, type PaneAssignments, type FourPaneId,
} from '../constants';
import { SETTING_KEYS, SETTINGS } from '../../../../shared/settings';
import type {
  CliOptions, IdleSuspendMode, PaneMode, ScreenStyle, SettingsUpdateResult, TabStyle, Tool, UserSettings,
} from '../api/types';

/** Settings whose field here is just the saved value, or what an absent one
 *  means (shared/settings.ts). The others are handled by name below. */
type PlainKey = Exclude<keyof UserSettings, 'paneAssignments' | 'idleSuspendMinutes' | 'cliUpdateNoticeSeen'>;
const PLAIN_KEYS = SETTING_KEYS.filter((k): k is PlainKey =>
  k !== 'paneAssignments' && k !== 'idleSuspendMinutes' && k !== 'cliUpdateNoticeSeen');

function withoutRetired(a: PaneAssignments): PaneAssignments {
  return Object.fromEntries(Object.entries(a).filter(([, t]) => !t || !isRetiredTool(t))) as PaneAssignments;
}

export class SettingsStore {
  dataPath = $state<string | null>(null);
  layoutMode = $state<LayoutMode | null>(null);
  yoloMode = $state<boolean>(false);
  paneAssignments = $state<PaneAssignments>(defaultPaneAssignments());
  paneMode = $state<PaneMode>('cli');
  tabStyle = $state<TabStyle>('tabs');
  /** 화면 구성: 'panes' = 영역별 탭 (default), 'groups' = 세로탭 그룹. */
  screenStyle = $state<ScreenStyle>('panes');
  /** 세로탭 접기: the rail is a thin edge strip that opens on hover. */
  groupRailCollapsed = $state<boolean>(false);
  /** 세로탭 너비 (px). */
  groupRailWidth = $state<number>(200);
  autoRestore = $state<boolean>(true);
  terminalLineHeight = $state<number>(1.0);
  terminalFontFamily = $state<string>('');
  cursorBlink = $state<boolean>(false);
  /** 작업 완료 알림: Windows notification when a claude/codex tab finishes out of view. */
  workDoneNotify = $state<boolean>(true);
  idleSuspendEnabled = $state<boolean>(false);
  /** 보고 있는 탭도 닫기 as saved: null = not chosen yet (tabs on screen are
   *  left alone; see visibleStandbyShown for what the toggle shows). */
  idleSuspendVisible = $state<boolean | null>(null);
  idleSuspendMinutes = $state<number>(10);
  /** 세션 닫는 방식: 'confirm' (확인 후) offers closing in a card instead. */
  idleSuspendMode = $state<IdleSuspendMode>('auto');
  /** The one-time notice that idle suspend now closes claude/codex tabs by their
   *  work was seen. Shown only while idleSuspendEnabled is on (see standbyNoticeDue). */
  standbyNoticeSeen = $state<boolean>(true);
  /** Same, for the later change that tabs on screen are closed too. One
   *  banner tells both: due while either is unseen. */
  standbyVisibleNoticeSeen = $state<boolean>(true);
  /** Days to keep an ended session's log (0 = forever). */
  logRetentionDays = $state<number>(30);
  /** Relaunch the desktop app elevated at startup. */
  runAsAdmin = $state<boolean>(false);
  /** Look for new versions of the app itself. Default ON. */
  checkAppUpdate = $state<boolean>(true);
  /** True once the data folder was confirmed on first run. Fresh installs
   *  start false → first-run picker; existing installs migrate to true. */
  dataPathConfirmed = $state<boolean>(false);
  /** True once the first-run setup guide was finished. Absent reads as done:
   *  the daemon writes an explicit false only for a fresh install, so an
   *  existing user can never be sent into the guide. */
  onboardingDone = $state<boolean>(true);
  /** Auto-update outdated CLIs at daemon startup. Default ON. */
  autoUpdateCli = $state<boolean>(true);
  /** Per-CLI launch options as persisted (may be empty on older configs —
   *  the daemon then falls back to the legacy global yoloMode). */
  cliOptions = $state<CliOptions>({});
  /** CLI 상태 신호 사용 (the CLIs report their own state). Default ON. */
  cliSignals = $state<boolean>(true);
  /** This start restored config.json from its backup (see SettingsSnapshot). */
  configRestored = $state<{ keptAs: string | null } | null>(null);
  /** CLI 상태 신호 is on but aie-signal.exe is gone (see SettingsSnapshot). */
  cliSignalsMissing = $state<boolean>(false);
  /** CLIs left alone at this start until the update notice is answered
   *  (see SettingsSnapshot). */
  cliUpdateNotice = $state<{ tools: string[] } | null>(null);
  loaded = $state<boolean>(false);

  constructor(private readonly client = new HttpClient()) {}

  get firstRun(): boolean {
    // Never on a failed load: the defaults above would read as a fresh install
    // and the setup guide would overwrite an existing user's settings.
    if (!this.loaded) return false;
    return !this.dataPathConfirmed || this.layoutMode === null || !this.onboardingDone;
  }

  /** Someone who had 유휴 탭 자동 종료 on before it closed Claude·Codex tabs by
   *  their work (or before it closed tabs on screen too) should hear once that it now works
   *  differently. Off, nothing changed for them. */
  get standbyNoticeDue(): boolean {
    return this.loaded && !this.firstRun && this.idleSuspendEnabled
      && (!this.standbyNoticeSeen || !this.standbyVisibleNoticeSeen);
  }

  /** What the 보고 있는 탭도 닫기 toggle shows: the choice, else what applies
   *  now — off while 유휴 탭 자동 종료 is on (tabs on screen are left alone
   *  until chosen), on while it is off (turning it on chooses it). */
  get visibleStandbyShown(): boolean {
    return this.idleSuspendVisible ?? !this.idleSuspendEnabled;
  }

  async load(): Promise<void> {
    const snap = await this.client.getSettings();
    for (const k of PLAIN_KEYS) this.assign(k, snap[k] ?? SETTINGS[k].absent);
    // A hand-edited value the daemon does not know runs as 'auto' there.
    if (this.idleSuspendMode !== 'confirm') this.idleSuspendMode = 'auto';
    // Before the pane defaults: an AI-only install has no cmd pane. (The
    // daemon already drops a retired tool saved on a pane; so does this.)
    setRetiredTools(snap.retiredTools ?? []);
    this.paneAssignments = { ...defaultPaneAssignments(), ...withoutRetired(snap.paneAssignments ?? {}) };
    this.idleSuspendMinutes = Math.max(1, snap.idleSuspendMinutes ?? SETTINGS.idleSuspendMinutes.absent);
    this.configRestored = snap.configRestored ?? null;
    this.cliSignalsMissing = snap.cliSignalsMissing === true;
    this.cliUpdateNotice = snap.cliUpdateNotice ?? null;
    this.loaded = true;
  }

  /** One setting into its field. `null` only where the field has that state. */
  private assign<K extends PlainKey>(k: K, v: UserSettings[K] | null): void {
    (this as unknown as Record<K, UserSettings[K] | null>)[k] = v;
  }

  async update(patch: Partial<UserSettings>): Promise<SettingsUpdateResult> {
    const result = await this.client.updateSettings(patch);
    // As the daemon counts it: answered, 유휴 탭 자동 종료 turned on here, or
    // 보고 있는 탭도 닫기 chosen either way. Turned on with no choice yet
    // and none now, it is chosen on.
    const turnedOn = patch.idleSuspendEnabled === true && !this.idleSuspendEnabled;
    const chose = patch.idleSuspendVisible !== undefined;
    if (patch.standbyNoticeSeen === true || turnedOn || chose) this.standbyNoticeSeen = true;
    if (patch.standbyVisibleNoticeSeen === true || turnedOn || chose) this.standbyVisibleNoticeSeen = true;
    if (chose) this.idleSuspendVisible = patch.idleSuspendVisible!;
    else if (turnedOn && this.idleSuspendVisible === null) this.idleSuspendVisible = true;
    // The daemon says where the notice stands after this save. Without
    // that, count it as the daemon does: answered explicitly, or by
    // switching 자동 업데이트 (saving it unchanged is no answer).
    if (result && result.cliSignalsMissing !== undefined) this.cliSignalsMissing = result.cliSignalsMissing;
    if (result && result.cliUpdateNotice !== undefined) {
      this.cliUpdateNotice = result.cliUpdateNotice;
    } else if (patch.cliUpdateNoticeSeen === true ||
        (patch.autoUpdateCli !== undefined && patch.autoUpdateCli !== this.autoUpdateCli)) {
      this.cliUpdateNotice = null;
    }
    for (const k of PLAIN_KEYS) {
      // Counted above: a notice once seen stays seen.
      if (k === 'standbyNoticeSeen' || k === 'standbyVisibleNoticeSeen') continue;
      const v = patch[k];
      if (v !== undefined) this.assign(k, v);
    }
    if (patch.paneAssignments !== undefined) {
      this.paneAssignments = { ...defaultPaneAssignments(), ...patch.paneAssignments };
    }
    if (patch.idleSuspendMinutes !== undefined) this.idleSuspendMinutes = Math.max(1, patch.idleSuspendMinutes);
    return result;
  }

  /** Default tool for a pane in the current layout. Maps 2/single panes to four-pane slots. */
  toolForPane(paneId: string): Tool | null {
    const slot = PANE_TO_FOUR_SLOT[paneId] as FourPaneId | undefined;
    return slot ? (this.paneAssignments[slot] ?? null) : null;
  }
}

export const settingsStore = new SettingsStore();

/** 설정 › 적용: the 보고 있는 탭도 닫기 value to send, or undefined for none.
 *  Turning 유휴 탭 자동 종료 on sends what the switch shows — the confirm
 *  text says the same — even when unchanged (the daemon's default for an
 *  unset choice could differ from a stale switch). Staying on, only a change
 *  from what was shown is sent, so an unrelated 적용 never answers the
 *  notice. Off or being turned off: nothing (the switch is hidden). */
export function visibleStandbyToSend(o: {
  enabled: boolean; wasEnabled: boolean; visible: boolean; shown: boolean;
}): boolean | undefined {
  if (!o.enabled) return undefined;
  if (!o.wasEnabled) return o.visible;
  return o.visible !== o.shown ? o.visible : undefined;
}
