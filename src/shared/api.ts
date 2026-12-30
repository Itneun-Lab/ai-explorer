/**
 * What the daemon and the window (and the remote web app) say to each other:
 * the JSON of /api/* and the messages of the stream, defined once. Types, and
 * the two small rules about tabs both sides must agree on. Settings are in
 * settings.ts.
 */
import type { Tool } from './settings.js';

export type { Tool };
export type SessionStatus = 'running' | 'exited' | 'orphaned';
export type EventKind = 'spawn' | 'output' | 'input' | 'resize' | 'exit';

export interface SessionRow {
  id: string;
  tool: Tool;
  cwd: string;
  command: string | null;
  profile: string | null;
  paneId: string | null;
  tabLabel: string | null;
  cliSessionId: string | null;
  status: SessionStatus;
  exitCode: number | null;
  createdAt: number;
  lastSeenAt: number;
  closedAt: number | null;
  /** Pin time (orders pinned tabs); null/absent = not pinned. */
  pinnedAt?: number | null;
  /** 세로탭 그룹 화면 구성: the group this tab belongs to and its slot (0-based).
   *  Independent of paneId, which keeps the tab's place in the pane layout. */
  groupId?: string | null;
  groupSlot?: number | null;
  /** When the session was closed on purpose: 세션 닫기, or the app's 유휴 탭
   *  자동 종료. Such a tab is not reopened at app start (staysClosed). Null on
   *  a closed tab = the app quit while it ran, so the next start may reopen it. */
  standbyAt?: number | null;
  /** Place in the tab bar (ascending), kept across restarts and reopens.
   *  The list itself comes running first, most recently seen first. */
  tabOrder?: number | null;
  /** 탭 메모: the user's note on the tab (app only); null/absent = none. */
  tabNote?: string | null;
  /** The tab's model and effort (shared/tabModel.ts); null/absent = the CLI's default. */
  model?: string | null;
  effort?: string | null;
}

/** Tab-bar order. A row without a place goes after those with one; rows
 *  without one keep their list order (a stable sort). */
export function compareTabOrder(a: Pick<SessionRow, 'tabOrder'>, b: Pick<SessionRow, 'tabOrder'>): number {
  const x = a.tabOrder ?? null;
  const y = b.tabOrder ?? null;
  if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
  return x - y;
}

/** Where a tab stands (daemon http/routes/sessions.ts SessionInfoState). */
export type TabInfoState = 'running' | 'starting' | 'cli-gone' | 'closed' | 'exited';

/** GET /api/sessions/:id/info — what the app and the CLI each know about one
 *  tab. Reachable from the app's own window only: the remote web has its own
 *  server and routes (remote/server.ts), none of them this one. */
export interface TabInfo {
  id: string;
  tabLabel: string | null;
  /** The tool as stored: claude, codex, agy, shell, … */
  tool: string;
  /** The start command as stored (null: the tool's own name); the user's
   *  extra flags are not part of it. */
  command: string | null;
  profile: string | null;
  cwd: string;
  state: TabInfoState;
  createdAt: number;
  lastSeenAt: number;
  /** Folder of the tab's event log: events.ndjson, then events-N.ndjson as it rotates. */
  logDir: string;
  /** null: a tab with no CLI conversation (shell, …). For claude, codex and
   *  agy: the id the app tracks for the tab (row.cliSessionId, null while
   *  unknown — also when the user's own flags choose the conversation) and
   *  the CLI's own title for it (null: none — agy has no title source). */
  conversation: { id: string | null; title: string | null } | null;
}

/** 세션 닫힘: the tab is there, its CLI is not; opening it continues the
 *  same conversation (see keepsConversation). One state on screen, whoever closed it. */
export const isClosed = (s: Pick<SessionRow, 'status'>): boolean => s.status === 'orphaned';

/** Reopening goes on with the tab's conversation; the other tools start anew. */
export const keepsConversation = (s: Pick<SessionRow, 'tool'>): boolean =>
  s.tool === 'claude' || s.tool === 'codex' || s.tool === 'agy';

/** A closed tab that app start leaves closed (see SessionRow.standbyAt). */
export const staysClosed = (s: Pick<SessionRow, 'status' | 'standbyAt'>): boolean =>
  s.status === 'orphaned' && s.standbyAt != null;

/** A 세로탭 그룹: one screen of 2 or 4 slots, one tab per slot. */
export interface TabGroupDto {
  id: string;
  name: string;
  layout: 'two' | 'four';
  sortOrder: number;
  collapsed: boolean;
  /** A GroupColor name; null/absent = uncoloured. */
  color?: string | null;
  /** 그룹 닫기: when the group was closed (epoch ms); null/absent = open. */
  closedAt?: number | null;
}

export interface GroupMoveDto { id: string; groupId: string | null; slot: number | null }

export interface CreateSessionRequest {
  tool: Tool;
  cwd: string;
  cols: number;
  rows: number;
  paneId?: string;
  tabLabel?: string;
  profile?: string;
  yoloMode?: boolean;
  command?: string;
  /** Append the CLI's "resume last conversation in this cwd" flag (claude
   *  --continue, codex resume --last). Use when opening an
   *  existing project folder so prior history is picked up. */
  resume?: boolean;
  /** 세로탭 그룹: open straight into this group's slot. */
  groupId?: string | null;
  groupSlot?: number | null;
  /** Start on this model / effort (shared/tabModel.ts); absent or null = the CLI's default. */
  model?: string | null;
  effort?: string | null;
  /** Start on this CLI conversation (a row's cliSessionId) instead of the
   *  folder's newest one: 닫은 탭 다시 열기. Used with `resume: true`; the
   *  daemon starts it by id (claude `--resume`, codex `resume`) and ignores
   *  an id that is not a UUID. */
  conversationId?: string | null;
}

/** GET /api/tools/claude-new-conversation: may a second claude tab be opened
 *  on a folder that already has one? Only when a new claude tab gets a
 *  conversation id of its own (`--session-id`). `reason` when not: 'version'
 *  (claude older than 2.0.73, or its version not known yet), 'own-flags'
 *  (the user's CLI 설정 choose the conversation themselves). */
export interface ClaudeNewConversation {
  available: boolean;
  reason: 'version' | 'own-flags' | null;
}

export interface ModelEntry { id: string; label: string }
/** GET /api/models/:tool. `error`: why the list is empty or partial (Korean). */
export interface ModelList {
  tool: string;
  models: ModelEntry[];
  /** Levels to offer when the model has no entry in effortsByModel. [] = no effort row. */
  efforts: string[];
  effortsByModel?: Record<string, string[]>;
  error?: string;
}

export interface SessionEvent {
  seq: number;
  ts: number;
  kind: EventKind;
  payload: Record<string, unknown>;
}

/** A size to apply, or output to write, in order. */
export type ScreenStep = { cols: number; rows: number } | { data: string };

export interface RestoreOffer {
  id: string;
  tool: Tool;
  cwd: string;
  tabLabel: string | null;
  lastSeenAt: number;
  paneId: string | null;
  screenPreview: string;
}

/** 작업 중 / 완료 / 확인 필요 of a claude or codex tab, read by the daemon
 *  from the terminal title the CLI sets. 'done' is "this reply ended": the
 *  CLI may start again by itself (a background shell or agent returned). */
export type WorkState = 'idle' | 'working' | 'done' | 'input';

export interface WorkInfo {
  state: WorkState;
  /** When this state began (done/input: when the spinner stopped). */
  since: number;
  /** done/input, and idle after a run too short to be work: how long the
   *  run that just ended took. */
  runMs?: number;
  /** done: background shells claude reported still running at the stop. */
  background?: number;
  /** done: background agents claude reported it still waits for at the stop
   *  ("1 background agent to finish"). They run inside claude, with no
   *  process of their own, so this is the only sign of them. Also kept on
   *  idle after a run too short to be work. Not read by 유휴 탭 자동 종료 or the work-done
   *  notification (they read `background`); listeners hear it with the stop
   *  only, a line drawn just after updates it quietly (see set). */
  agents?: number;
  /** done, claude only: the reply ended, but shells or agents it started
   *  still run (servers aside), so the work isn't finished: no ✓, no notice.
   *  Gone, with the same `since`, once they end without claude taking it up
   *  again, or only servers are left: that is the finish. */
  unfinished?: true;
}

export type WorkStateItem = ({ id: string } & WorkInfo) | { id: string; gone: true };

/** "출력 없이 백그라운드에서 실행 중" — an AI tab whose CLI rests while
 *  something it started still runs (daemon session/BackgroundMonitor.ts). */
export interface BackgroundInfo {
  /** What still runs (unique program names; may be empty when only a count says so). */
  names: string[];
  /** claude: background agents it still waits for. */
  agents?: number;
  /** claude: background shells it reported. */
  shells?: number;
  /** agy: commands its footer says are running. */
  tasks?: number;
}

export type BackgroundMark = { id: string } & BackgroundInfo;
export type BackgroundItem = BackgroundMark | { id: string; gone: true };

/** `used: null` = the tab has no value any more (removed). */
export interface ContextItem {
  id: string;
  used: number | null;
  window: number | null;
  /** The conversation file's mtime (epoch ms); 0 on a removal. */
  at: number;
}

export interface ContextInfo {
  used: number;
  window: number | null;
  at: number;
}

/** A tab 확인 후 offers for closing (shown in the window's card). */
export interface StandbyOffer {
  id: string;
  /** When its work ended (WorkInfo.since; for a tab that never worked, when
   *  it went idle). Also what a dismissal is tied to. */
  since: number;
}

/** Why 세션 닫기 left the tab as it was. */
export type StandbyRefusal =
  | 'closed'          // not running any more (closed, already resting)
  | 'no-conversation' // the app doesn't know its conversation
  | 'background'      // the background mark, or a background shell it mentioned
  | 'working'         // working again
  | 'input'           // waiting for an approval or a choice
  | 'typed'           // typed into lately, or a draft in its prompt
  | 'process'         // a process the work left is still running
  | 'not-ready'       // its work ended too recently (or no work state yet)
  | 'withdrawn';      // not offered (any more), or 확인 후 / idle suspend is off now

export type StandbyAcceptResult = { ok: true } | { ok: false; reason: StandbyRefusal };

/** Server → client over WS. */
export type ServerWsMsg =
  | { t: 'event'; sid: string; seq: number; ts: number; kind: EventKind; payload: Record<string, unknown> }
  // Sentinel sent once per attach after backfill completes, before live
  // subscription starts. The client batches all replay output and flushes it
  // synchronously on this signal, then snaps the viewport to the bottom.
  | { t: 'replay-end'; sid: string }
  // Cross-client session-set sync. Daemon broadcasts this to every connected
  // socket whenever any SessionManager mutation lands (create/kill/restart/
  // rename/movePane/restore/exit). Clients re-fetch listSessions() so a tab
  // created in Electron appears in the web client and vice versa.
  | { t: 'sessions-changed' }
  // Data-folder reachability — sent on connect and on every change. While
  // ok is false the daemon refuses new tabs (503 'data-unreachable').
  | { t: 'storage'; ok: boolean; path: string; reason?: string; logError?: string }
  // claude/codex tabs' work state (daemon session/workState.ts): every tab
  // on connect (`full` replaces what the client had), then each change.
  | { t: 'work-state'; full?: boolean; items: WorkStateItem[] }
  // AI tabs running something in the background while the CLI rests: every
  // marked tab on connect (`full`), then each change (`gone`: mark off).
  | { t: 'background'; full?: boolean; items: BackgroundItem[] }
  // Context size of claude/codex tabs: every tab with a value on connect
  // (`full`), then each change (`used: null`: no value any more).
  | { t: 'context'; full?: boolean; items: ContextItem[] }
  // 세션 닫는 방식 확인 후: the tabs offered for closing, the whole list on
  // connect and on every change (daemon IdleSuspendMonitor).
  | { t: 'standby-offers'; items: StandbyOffer[] }
  // Tab schedules (daemon schedule/ScheduleService.ts): re-fetch the list;
  // a notice to show; a tab a schedule reopened got a new id (arrives before
  // that reopen's sessions-changed). None carries `sid`: they are global.
  | { t: 'schedules-changed' }
  | { t: 'schedule-notice'; kind: ScheduleNoticeKind; name: string; label: string | null; reason?: string }
  | { t: 'session-replaced'; oldId: string; newId: string }
  | { t: 'error'; sid?: string; code: string; message: string };

/** 탭 예약 작업 — GET /api/schedules (daemon http/routes/schedules.ts). */
export type ScheduleTargetState = 'running' | 'cli-off' | 'closed' | 'gone';
export type ScheduleNoticeKind = 'added' | 'skipped' | 'failed' | 'missed';
export type RunOutcome = 'waiting' | 'delivered' | 'skipped' | 'missed' | 'failed';

export interface ScheduleRunView {
  id: number;
  scheduleId: string;
  scheduleName: string;
  targetLabel: string | null;
  /** ISO: the time it was due (a manual run: when it was started). */
  slotAt: string;
  /** Started with 지금 실행, not by the clock. */
  manual: boolean;
  startedAt: string;
  deliveredAt: string | null;
  sessionId: string | null;
  outcome: RunOutcome;
  reason: string | null;
  /** How the work the prompt started ended. */
  workState: 'done' | 'input' | null;
  workEndAt: string | null;
}

export interface ScheduleView {
  id: string;
  name: string;
  kind: 'daily' | 'once';
  /** daily: 'HH:MM'. */
  timeHm: string | null;
  /** daily: days of the week, 0 = Sunday; null = every day. */
  days: number[] | null;
  /** once: ISO. */
  onceAt: string | null;
  prompt: string;
  enabled: boolean;
  createdAt: string;
  /** ISO, null when it will not run again (off, or a one-time one done). */
  nextAt: string | null;
  target: { sessionId: string; label: string | null; state: ScheduleTargetState };
  /** A run of it is under way: why it waits, or null while it acts. */
  running: { waitingReason: string | null } | null;
  /** The last run delivered its prompt and the daemon still follows the work
   *  (its end not seen yet). `running` is null then. */
  watching: boolean;
  lastRun: ScheduleRunView | null;
}

/** Client → server over WS. */
export type ClientWsMsg =
  | { t: 'attach'; sid: string; fromSeq?: number }
  | { t: 'detach'; sid: string }
  | { t: 'write'; sid: string; data: string }
  | { t: 'resize'; sid: string; cols: number; rows: number };

/** CLIs the 사용량 panel reads (daemon usage/types.ts). */
export type UsageTool = 'claude' | 'codex' | 'agy';

/** Why a report has no numbers. */
export type UsageProblem =
  | 'signed-out'     // no subscription login on this PC
  | 'api-key'        // signed in with an API key: no subscription quota
  | 'expired'        // the login's token ran out; the CLI renews it when it runs
  | 'rejected'       // the server refused the token (401/403)
  | 'rate-limited'   // asked too often (429); see retryAt
  | 'not-installed'  // agy: not on PATH
  | 'unsupported'    // the login is kept where the app doesn't read (codex: OS keyring)
  | 'updating'       // the app is updating this CLI right now
  | 'error';         // network, timeout, an answer that couldn't be read

export interface UsageWindow {
  /** Stable within a tool: `five_hour`, `weekly`, `weekly:opus`, `gemini-5h`… */
  id: string;
  /** Shown as is: "5시간", "주간 · Opus", "Gemini · 주간". */
  label: string;
  /** Share of the limit used, 0–100; null when not reported. */
  usedPct: number | null;
  /** ISO time the window starts over; null when unknown or not started. */
  resetsAt: string | null;
  /** Window length in seconds, when known. */
  durationSec: number | null;
}

export interface UsageReport {
  tool: UsageTool;
  /** ISO time of this reading. */
  fetchedAt: string;
  ok: boolean;
  /** Email of the signed-in account. */
  account?: string;
  /** Plan name: "Team 5x", "Plus", "Max 20x"… */
  plan?: string;
  windows: UsageWindow[];
  /** Extra one-liners: "추가 사용량 $3.20 / $50.00", "크레딧 120". */
  notes: string[];
  problem?: UsageProblem;
  /** Short Korean explanation for `problem`. Never holds a token or a response body. */
  message?: string;
  /** rate-limited: ISO time to ask again. */
  retryAt?: string;
}

export interface HistoryEntry {
  tool: Tool;
  name: string;
  path: string;
  usedAt: number;
}

/** What the npm-based installs need. `npm` is the one that matters; `nodeVersion`
 *  is `node --version` (e.g. "v22.11.0"), null when Node.js isn't found. */
export interface ToolPrereqs {
  node: boolean;
  npm: boolean;
  winget: boolean;
  nodeVersion?: string | null;
}

export const VERSIONED_TOOLS = ['claude', 'codex', 'agy', 'opencode'] as const;
export type VersionedTool = (typeof VERSIONED_TOOLS)[number];

/**
 * Who keeps the CLI that runs up to date:
 *  - 'npm'   — the command on PATH is npm's global shim for our package, so
 *              `npm install -g` replaces the very copy the user runs.
 *  - 'other' — a native installer, winget, scoop… put it there. `npm install
 *              -g` would only add a second copy beside it (claude's native
 *              build updates itself), so the app must leave it alone.
 *  - null    — not installed, or where it lives couldn't be read.
 */
export type ToolManager = 'npm' | 'other' | null;

export interface ToolVersionInfo {
  tool: VersionedTool;
  current: string | null;
  latest: string | null;
  /** A newer version exists. Only `managed === 'npm'` ones are the app's to install. */
  updateAvailable: boolean;
  managed: ToolManager;
  /** The executable PATH resolves to (what a tab would run), or null. */
  path: string | null;
}

export interface FsEntry {
  name: string;
  /** Full absolute path. */
  path: string;
}

export interface FsListResponse {
  /** The directory we just listed. Empty string when we returned drive roots. */
  path: string;
  /** Parent directory absolute path, or null if at a root (drive letter on Windows). */
  parent: string | null;
  /** Subdirectories of `path`, sorted alphabetically. */
  entries: FsEntry[];
  /** On Windows, the list of mounted drive letters (e.g. `['C:\\', 'D:\\']`). */
  drives?: string[];
  /** User home directory — handy for the picker UI as a shortcut. */
  home: string;
}

export interface ProjectFolder {
  name: string;
  path: string;
  /** Regular files found anywhere inside (0 = empty folder). */
  files: number;
  bytes: number;
  /** Newest mtime of the folder or anything inside it (ms). */
  lastModified: number;
  /** Stopped counting at the cap — files/bytes are lower bounds. */
  truncated: boolean;
}

export interface ProjectFolderGroup {
  /** Folder name under dataPath — usually a Tool, but legacy names (gemini) too. */
  tool: string;
  folders: ProjectFolder[];
}

export interface ProjectFoldersResponse {
  root: string;
  groups: ProjectFolderGroup[];
}

/** Settings › CLI 설정 › 상태줄 — applied = preset in place, other = a
 *  different status line is configured, none = no status line. */
export type StatusLineState = 'applied' | 'other' | 'none';
export type StatusLineTool = 'claude' | 'codex' | 'agy';
export interface StatusLineInfo {
  state: StatusLineState;
  /** The pre-apply settings were recorded, so revert is possible. */
  revertable: boolean;
}
export type StatusLineInfos = Record<StatusLineTool, StatusLineInfo>;

/** Settings › 공통 지침 — each CLI's global instruction file(s). Files are
 *  addressed by (tool, id); the daemon derives the path. */
export type AgentRulesTool = 'claude' | 'codex' | 'agy';
export interface AgentRulesFileInfo {
  /** 'main' | 'override' (codex) | 'agents' | 'config-gemini' | 'config-agents' (agy). */
  id: string;
  path: string;
  exists: boolean;
  size: number | null;
  mtimeMs: number | null;
  /** The CLI reads this file today. */
  active: boolean;
  /** Id of the file the CLI reads instead of this one. */
  shadowedBy?: string;
}
export interface AgentRulesDoc {
  path: string;
  exists: boolean;
  /** LF-normalized text without BOM; null when absent or not editable. */
  content: string | null;
  /** sha256 of the raw bytes; null when absent. */
  hash: string | null;
  editable: boolean;
  reason?: 'too-large' | 'not-utf8' | 'not-file';
  /** Absent but can be created by saving. */
  creatable: boolean;
  size: number | null;
  mtimeMs: number | null;
}

/** Settings › 스킬 — GET /api/skills (daemon util/skills.ts). The bundled
 *  skills are installed as one group (`ai-explorer`) per CLI. */
export type SkillTool = 'claude' | 'codex' | 'agy';
export type SkillState = 'absent' | 'installed' | 'foreign';
/** 'unsafe-path': the group folder's path has a character a shell expands
 *  inside double quotes ($ ` "), so the commands written into SKILL.md would
 *  break — not installed there. */
export type SkillNote = 'unsafe-path';
export interface SkillModifiedFile { path: string; kind: 'changed' | 'deleted' | 'added' }
/** A skill's old single folder: `app` = written by 3.5.36 (marker), else the
 *  user's own skill of the same name. `blocked`: a link or a folder that
 *  could not be fully read — left for the user to tidy. */
export interface SkillLegacyFolder {
  skill: string;
  dir: string;
  kind: 'app' | 'personal';
  blocked: 'linked' | 'incomplete' | null;
}
export interface SkillGroupCliStatus {
  cliInstalled: boolean;
  state: SkillState;
  /** The group folder is, or contains, a symlink / junction: left alone. */
  linked: boolean;
  /** The group folder could not be fully looked at: left alone. */
  incomplete: boolean;
  installedVersion: string | null;
  updateAvailable: boolean;
  modifiedFiles: SkillModifiedFile[];
  notes: SkillNote[];
  /** The group folder for this CLI (shown on screen). */
  dir: string;
  /** Old single folders moved to the backups when the group is applied. */
  legacy: SkillLegacyFolder[];
  stateHash: string;
}
export interface SkillGroupInfo {
  name: string;
  version: string;
  title: string;
  description: string;
  skills: { name: string; title: string; description: string }[];
  /** The bundled copy cannot be installed (broken template …). */
  error?: string;
}
export interface SkillsSnapshot {
  group?: SkillGroupInfo;
  clis?: Record<SkillTool, SkillGroupCliStatus>;
  /** What 3.5.36 installed for OpenCode (no longer supported): cleanup only. */
  opencodeLegacy?: { folders: SkillLegacyFolder[]; stateHash: string } | null;
  backupDir: string;
  /** Set when the app could not find its bundled skills. */
  error?: string;
}
export interface SkillActionResult extends SkillsSnapshot {
  ok: true;
  changed: boolean;
  backup: string | null;
  /** Old folders that could not be moved (the group is applied anyway). */
  warnings: string[];
}

export interface ProcessUsage {
  pid: number;
  /** Executable file name (e.g. `claude.exe`); '' when unreadable. */
  name: string;
  /** Bytes. The private working set — Task Manager's "메모리" column — or,
   *  when this Windows can't report that (`UsageRead.exact` false), the
   *  plain working set. */
  memory: number;
  /** Bytes of commit charge (private bytes). */
  commit: number;
  /** A window program. Closing the tab leaves it running (see
   *  killConsoleMembers), so its memory isn't reclaimed by closing. */
  gui: boolean;
}

export interface SessionResources {
  sessionId: string;
  /** False when only the shell could be measured (no per-tab job). */
  tracked: boolean;
  /** Last output time (ms), so the panel can show how long a tab was quiet. */
  lastSeenAt: number | null;
  /** Last time the tab was producing work (ms) — any output is not work
   *  (mouse-move replies, status ticks); the panel's "출력 중" reads this. */
  lastBusyAt: number | null;
  memory: number;
  commit: number;
  processes: ProcessUsage[];
}

export interface ResourceSnapshot {
  /** False where processes can't be read (non-Windows, FFI failure). */
  supported: boolean;
  /** `memory` is the private working set (Task Manager's "메모리"). */
  exact: boolean;
  sessions: SessionResources[];
  app: { memory: number; commit: number; processCount: number } | null;
  system: { total: number; available: number };
}

// ── 원격 웹 (Settings › 원격 웹) ─────────────────────────────────────
export interface RemoteDeviceView {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  push: boolean;
}
export interface RemoteStatus {
  /** The setting (config.remoteWeb.enabled). */
  enabled: boolean;
  /** The setting, or the default. */
  port: number;
  listening: boolean;
  /** Why it is not listening although on, or why the last change failed. */
  error: string | null;
  /** [] while off: the file is not opened then. */
  devices: RemoteDeviceView[];
  code: { code: string; expiresAt: number } | null;
  serveCommand: string;
}

export interface RemoteTailscale {
  /** The tailscale executable ran at all. */
  found: boolean;
  /** BackendState is Running. */
  running: boolean;
  /** `https://<dnsname>` of this PC, when running and known. */
  address: string | null;
  /** HTTPS certificates are enabled for the tailnet. */
  certs: boolean;
  /** Some serve handler proxies to this app's port on localhost. */
  serveOk: boolean;
  /** Serve has handlers but none points at this app's port. */
  serveOther: boolean;
}
