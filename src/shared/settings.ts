/**
 * The user's settings, defined once for the daemon and the window: type, what
 * PUT /api/settings accepts, and what an absent value means. A new setting
 * goes into UserSettings and SETTINGS here, a field in settingsStore, and its
 * place in 설정. Plain TypeScript with no imports: both builds use this file.
 */

/** `gemini` was removed (the consumer CLI is being sunset): old rows and
 *  configs may still carry the slug, but no new tab can use it. */
export const SUPPORTED_TOOLS = ['claude', 'codex', 'agy', 'opencode', 'cursor', 'shell'] as const;
export type Tool = (typeof SUPPORTED_TOOLS)[number];

export const LAYOUT_MODES = ['four', 'two', 'single'] as const;
export type LayoutMode = (typeof LAYOUT_MODES)[number];

export const FOUR_PANE_IDS = ['pane-top-left', 'pane-top-right', 'pane-bottom-left', 'pane-bottom-right'] as const;
export type FourPaneId = (typeof FOUR_PANE_IDS)[number];
export type PaneAssignments = Partial<Record<FourPaneId, Tool>>;

/** How panes pick their CLI: 'cli' = 영역별 CLI 지정 (each pane has an
 *  assigned tool), 'free' = the + menu starts with a CLI picker.
 *  paneAssignments is kept in free mode, so switching back restores it. */
export const PANE_MODES = ['cli', 'free'] as const;
export type PaneMode = (typeof PANE_MODES)[number];

/** 탭 표시 방식: 'tabs' = 가로 탭, 'list' = 헤더 하나 + 목록, 'auto' = 넘칠 때만 목록. */
export const TAB_STYLES = ['tabs', 'list', 'auto'] as const;
export type TabStyle = (typeof TAB_STYLES)[number];

/** 화면 구성: 'panes' = 영역별 탭, 'groups' = 세로탭 그룹. */
export const SCREEN_STYLES = ['panes', 'groups'] as const;
export type ScreenStyle = (typeof SCREEN_STYLES)[number];

/** 세션 닫는 방식: 'auto' = 자동, 'confirm' = 확인 후. */
export const IDLE_SUSPEND_MODES = ['auto', 'confirm'] as const;
export type IdleSuspendMode = (typeof IDLE_SUSPEND_MODES)[number];

export const CLI_OPTION_TOOLS = ['claude', 'codex', 'agy', 'opencode'] as const;
export type CliOptionTool = (typeof CLI_OPTION_TOOLS)[number];

export interface CliToolOptions {
  /** Auto-approve risky actions (the tool's YOLO flag). */
  yolo?: boolean;
  /** codex only: `--no-daemon` — run without the shared background app-server.
   *  Needed when AI Explorer runs elevated. Default ON. */
  noDaemon?: boolean;
  /** Free-form extra arguments appended to the command. */
  extraArgs?: string;
  /** claude and codex only: ask the CLI to answer in Korean (daemon
   *  config/cliLanguage.ts). Default off. */
  korean?: boolean;
}
export type CliOptions = Partial<Record<CliOptionTool, CliToolOptions>>;

/** Extra args end up inside a cmd.exe command line (`cmd /k … (A || B)`), so
 *  shell metacharacters would chain commands or break the resume fallback. */
const EXTRA_ARGS_BAD_CHARS = '&|<>^\\r\\n';
export const EXTRA_ARGS_BAD = new RegExp(`[${EXTRA_ARGS_BAD_CHARS}]`);
export const EXTRA_ARGS_PATTERN = `^[^${EXTRA_ARGS_BAD_CHARS}]*$`;
export const EXTRA_ARGS_MAX = 300;

/** What PUT /api/settings takes, and config.json keeps under the same names. */
export interface UserSettings {
  /** Root directory for per-session event logs. */
  dataPath: string;
  layoutMode: LayoutMode;
  /** Legacy global switch; cliOptions replaced it. */
  yoloMode: boolean;
  /** Default CLI per four-pane slot. 2/single layouts map back to these. */
  paneAssignments: PaneAssignments;
  paneMode: PaneMode;
  tabStyle: TabStyle;
  screenStyle: ScreenStyle;
  /** 세로탭 그룹: the left rail folded to a thin edge strip that opens on hover. */
  groupRailCollapsed: boolean;
  /** 세로탭 그룹: the left rail's width in px. */
  groupRailWidth: number;
  /** All pending-restore sessions are accepted on app load. */
  autoRestore: boolean;
  /** xterm line height multiplier. Applied on mount. */
  terminalLineHeight: number;
  /** xterm CSS font-family list (absent: the Consolas stack). Applied on mount. */
  terminalFontFamily: string;
  /** xterm's own 500ms cursor blink timer. Off: CLIs like codex/claude/agy
   *  ship their own cursor signalling and the timer mostly adds noise. */
  cursorBlink: boolean;
  /** Windows notification when a claude/codex tab finishes (or waits for a
   *  confirmation) while the window or that tab is not in view. */
  workDoneNotify: boolean;
  /** Idle-tab suspend: end a tab's CLI after it's been idle this long,
   *  reclaiming memory. Every tab stays restorable (orphaned), as after
   *  세션 닫기. claude/codex tabs that know their conversation are closed once
   *  their work is done, on screen too when idleSuspendVisible; the rest once
   *  quiet, and only while hidden. */
  idleSuspendEnabled: boolean;
  /** 보고 있는 탭도 닫기: claude/codex tabs on screen are closed too (3.5.56).
   *  Only true does: absent (everyone who had idle suspend on before, until
   *  they answer the notice) and false leave tabs on screen alone. Set true
   *  when the setting is turned on with it absent, or the notice is accepted. */
  idleSuspendVisible: boolean;
  /** Minutes before a tab is suspended. */
  idleSuspendMinutes: number;
  /** 세션 닫는 방식 for claude/codex tabs that would be closed: 'auto' closes
   *  them by itself, 'confirm' (확인 후) only offers it in a card and
   *  waits for 세션 닫기. The other tabs' idle end (agy, tabs without a known
   *  conversation) stays automatic either way. */
  idleSuspendMode: IdleSuspendMode;
  /** The user saw the one-time notice that 유휴 탭 자동 종료 now closes
   *  claude/codex tabs by their work, or turned the setting on themselves. Only
   *  users who had it on before that change see the notice. */
  standbyNoticeSeen: boolean;
  /** Same, for the later change that tabs on screen may be closed too
   *  (3.5.56, idleSuspendVisible). Only decides whether the notice shows. Set
   *  with standbyNoticeSeen when the notice is answered, the setting turned
   *  on, or idleSuspendVisible chosen; absent for everyone who had it on before. */
  standbyVisibleNoticeSeen: boolean;
  /** Delete a session's event log this many days after it ended; 0 keeps
   *  logs forever. Running/restorable sessions are never pruned. */
  logRetentionDays: number;
  /** Relaunch the Electron app elevated (UAC) at startup. Read by the
   *  Electron main process before the daemon starts. */
  runAsAdmin: boolean;
  /** Look for new versions of the app itself (GitHub Releases), download them
   *  and install them at the next start. Read from config.json by the
   *  Electron main process. */
  checkAppUpdate: boolean;
  /** The user confirmed the data folder on first run. Installs whose config
   *  predates this flag are migrated to true on load, so the first-run picker
   *  never appears for users who were already running. */
  dataPathConfirmed: boolean;
  /** The first-run setup guide (data folder → CLI install → layout → options)
   *  was finished. The daemon writes an explicit false only for a fresh
   *  install, so an existing user can never be sent into the guide. */
  onboardingDone: boolean;
  /** Auto-update outdated AI CLIs at daemon startup, before any session's PTY
   *  spawns (codex can't update while running). Checked at every start. */
  autoUpdateCli: boolean;
  /** The user answered the one-time notice that the startup update now covers
   *  npm CLIs under a non-ASCII folder (daemon util/cliUpdateNotice.ts), or
   *  chose 자동 업데이트 themselves. Until then those CLIs are left alone at
   *  start. Saved only, never sent to the window. */
  cliUpdateNoticeSeen: boolean;
  /** Per-CLI launch options (설정 › CLI 설정). Absent → legacy `yoloMode` for
   *  YOLO-capable CLIs and codex `--no-daemon` ON (daemon config/cliOptions.ts). */
  cliOptions: CliOptions;
  /** 설정 › CLI 설정 › CLI 상태 신호 사용: start claude, codex and agy tabs so
   *  the CLI itself reports when it works, waits and finishes (daemon
   *  config/cliSignals.ts). Off adds nothing to any CLI's start and every tab
   *  is judged by its screen as before. */
  cliSignals: boolean;
}

interface SettingDef<T> {
  /** JSON schema of an accepted value. */
  schema: Record<string, unknown>;
  /** What an absent value means; null = "not chosen yet" is its own state. */
  absent: T | null;
}

const bool = { type: 'boolean' };
const oneOf = (values: readonly string[]): Record<string, unknown> => ({ type: 'string', enum: [...values] });

export const SETTINGS = {
  dataPath: { schema: { type: 'string', minLength: 1 }, absent: null },
  layoutMode: { schema: oneOf(LAYOUT_MODES), absent: null },
  yoloMode: { schema: bool, absent: false },
  paneAssignments: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: Object.fromEntries(FOUR_PANE_IDS.map((id) => [id, oneOf(SUPPORTED_TOOLS)])),
    },
    absent: {},
  },
  paneMode: { schema: oneOf(PANE_MODES), absent: 'cli' },
  tabStyle: { schema: oneOf(TAB_STYLES), absent: 'tabs' },
  screenStyle: { schema: oneOf(SCREEN_STYLES), absent: 'panes' },
  groupRailCollapsed: { schema: bool, absent: false },
  groupRailWidth: { schema: { type: 'integer', minimum: 160, maximum: 480 }, absent: 200 },
  autoRestore: { schema: bool, absent: true },
  terminalLineHeight: { schema: { type: 'number', minimum: 0.8, maximum: 2.0 }, absent: 1.0 },
  terminalFontFamily: { schema: { type: 'string', minLength: 1, maxLength: 200 }, absent: '' },
  cursorBlink: { schema: bool, absent: false },
  workDoneNotify: { schema: bool, absent: true },
  idleSuspendEnabled: { schema: bool, absent: false },
  idleSuspendVisible: { schema: bool, absent: null },
  idleSuspendMinutes: { schema: { type: 'integer', minimum: 1, maximum: 1440 }, absent: 10 },
  idleSuspendMode: { schema: oneOf(IDLE_SUSPEND_MODES), absent: 'auto' },
  standbyNoticeSeen: { schema: bool, absent: false },
  standbyVisibleNoticeSeen: { schema: bool, absent: false },
  logRetentionDays: { schema: { type: 'integer', minimum: 0, maximum: 3650 }, absent: 30 },
  runAsAdmin: { schema: bool, absent: false },
  checkAppUpdate: { schema: bool, absent: true },
  dataPathConfirmed: { schema: bool, absent: false },
  onboardingDone: { schema: bool, absent: true },
  autoUpdateCli: { schema: bool, absent: true },
  cliUpdateNoticeSeen: { schema: bool, absent: false },
  cliOptions: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: Object.fromEntries(CLI_OPTION_TOOLS.map((t) => [t, {
        type: 'object',
        additionalProperties: false,
        properties: {
          yolo: bool,
          noDaemon: bool,
          korean: bool,
          extraArgs: { type: 'string', maxLength: EXTRA_ARGS_MAX, pattern: EXTRA_ARGS_PATTERN },
        },
      }])),
    },
    absent: {},
  },
  cliSignals: { schema: bool, absent: true },
} satisfies { [K in keyof UserSettings]: SettingDef<UserSettings[K]> };

/** `n` brought inside what the setting accepts. */
export function clampSetting(
  key: 'groupRailWidth' | 'terminalLineHeight' | 'idleSuspendMinutes' | 'logRetentionDays', n: number,
): number {
  const { minimum, maximum } = SETTINGS[key].schema;
  return Math.max(minimum, Math.min(maximum, n));
}

export const SETTING_KEYS = Object.keys(SETTINGS) as (keyof UserSettings)[];

/** GET /api/settings: the saved values (absent ones left out) and what only
 *  the daemon knows. */
export interface SettingsSnapshot extends Partial<Omit<UserSettings, 'dataPath' | 'cliUpdateNoticeSeen'>> {
  dataPath: string;
  /** npm CLIs under a non-ASCII folder whose startup update began working in
   *  3.5.40, left alone at this start until the notice is answered. */
  cliUpdateNotice?: { tools: string[] };
  /** This start found config.json unreadable and restored the previous save
   *  (config.json.bak). `keptAs` is where the unreadable file was kept (null
   *  if it couldn't be copied). */
  configRestored?: { keptAs: string | null };
  /** CLI 상태 신호 is on but its helper (aie-signal.exe) is gone: an antivirus
   *  may have quarantined it. Tabs then read their state from the screen. */
  cliSignalsMissing?: true;
  /** Tools this install doesn't offer or open (an install made after the app
   *  became AI-only; empty for everyone before). */
  retiredTools?: Tool[];
}

/** Response of PUT /api/settings. */
export interface SettingsUpdateResult {
  ok: true;
  /** The one-time CLI update notice after this save (null: none, or answered). */
  cliUpdateNotice?: { tools: string[] } | null;
  /** CLI 상태 신호 after this save: on, and aie-signal.exe is gone. */
  cliSignalsMissing?: boolean;
}
