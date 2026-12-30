import type {
  AgentRulesDoc, AgentRulesFileInfo, AgentRulesTool, ClaudeNewConversation,
  CreateSessionRequest, SkillActionResult, SkillsSnapshot, SkillTool, FsListResponse, HistoryEntry, ProjectFoldersResponse,
  StatusLineInfos, StatusLineTool, StandbyAcceptResult,
  GroupMoveDto, ModelList, ResourceSnapshot, RestoreOffer, ScheduleRunView, ScheduleView, ScreenStep, TabGroupDto, TabInfo, SessionRow, SettingsSnapshot, SettingsUpdateResult, Tool, ToolPrereqs, ToolVersionInfo, UsageReport, UsageTool, UserSettings,
} from './types';
import { daemonRequest } from './transport';
import { TOOL_LABELS } from '../constants';

/** Thrown by HttpClient on non-2xx responses. The `message` is the server's
 *  human-friendly `error` field when available, so UI components can surface
 *  it directly. `status` is kept around for the few places that legitimately
 *  branch on it (e.g. forced re-login on 401/429). */
export class HttpError extends Error {
  constructor(readonly status: number, readonly url: string, statusText: string, readonly body?: string) {
    super(messageFromBody(body) ?? `HTTP ${status} ${statusText} for ${url}`);
    this.name = 'HttpError';
  }
}

function messageFromBody(body: string | undefined): string | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
    // Fastify schema validation responds with `{statusCode, error: 'Bad
    // Request', message: 'body/idleSuspendMinutes must be >= 1'}`.
    // The `message` carries the actually useful detail; our own application
    // errors carry it on `error` only. Prefer message when it exists; if
    // both are strings and meaningful, join them so neither layer's detail
    // is lost.
    const errStr = typeof parsed.error === 'string' && parsed.error.trim() ? parsed.error.trim() : null;
    const msgStr = typeof parsed.message === 'string' && parsed.message.trim() ? parsed.message.trim() : null;
    if (errStr && msgStr && errStr.toLowerCase() !== msgStr.toLowerCase()) return `${errStr}: ${msgStr}`;
    return msgStr ?? errStr;
  } catch { /* not JSON — fall through */ }
  return null;
}

/** A tab the daemon would not start because its CLI is being updated
 *  (409 tool-updating), with the reason in words. */
export class ToolUpdatingError extends Error {
  constructor(readonly tool: string) {
    const label = (TOOL_LABELS as Record<string, string>)[tool] ?? (tool || 'CLI');
    super(`${label} 업데이트가 진행 중이라 지금은 열 수 없습니다. 업데이트가 끝나면 다시 시도하세요.`);
    this.name = 'ToolUpdatingError';
  }
}

/** A tab or install this install refuses: an AI-only install has no cmd,
 *  Cursor or OpenCode (409 tool-retired), with the reason in words. */
export class ToolRetiredError extends Error {
  constructor(readonly tool: string) {
    const label = (TOOL_LABELS as Record<string, string>)[tool] ?? (tool || '이 도구');
    super(`이 설치에서는 ${label}을(를) 사용할 수 없습니다. Claude·Codex·Antigravity를 사용해 주세요.`);
    this.name = 'ToolRetiredError';
  }
}

/** 409 'tool-updating' as a {@link ToolUpdatingError}, 409 'tool-retired' as
 *  a {@link ToolRetiredError}; anything else as is. */
export function liftToolUpdating(err: unknown): unknown {
  if (!(err instanceof HttpError) || err.status !== 409) return err;
  if (err.message !== 'tool-updating' && err.message !== 'tool-retired') return err;
  let tool = '';
  try {
    const t = (JSON.parse(err.body ?? '') as { tool?: unknown }).tool;
    if (typeof t === 'string') tool = t;
  } catch { /* no body */ }
  return err.message === 'tool-retired' ? new ToolRetiredError(tool) : new ToolUpdatingError(tool);
}

export class HttpClient {
  /** Run one API call through the daemon transport (IPC) and parse the
   *  JSON reply. No auth: the daemon only answers its own app. */
  private async fetchJson<T>(url: string, init?: { method?: string; body?: string }): Promise<T> {
    const res = await daemonRequest(init?.method ?? 'GET', url, init?.body);
    if (res.status < 200 || res.status >= 300) {
      throw new HttpError(res.status, url, '', res.body);
    }
    return (res.body ? JSON.parse(res.body) : undefined) as T;
  }

  async health(): Promise<{ ok: true; windowsBuild: number | null }> {
    return this.fetchJson('/api/health');
  }

  async listSessions(): Promise<SessionRow[]> {
    const r = await this.fetchJson<{ sessions: SessionRow[] }>('/api/sessions');
    return r.sessions;
  }

  /** Memory per running tab (실행 중인 세션 panel). */
  async getResources(): Promise<ResourceSnapshot> {
    return this.fetchJson('/api/resources');
  }

  /** The tab each pane last showed (saved whenever it changes): pane id →
   *  session id. Start-up auto-restore brings these back. */
  async paneActives(): Promise<Map<string, string>> {
    const r = await this.fetchJson<{ panes: Array<{ paneId: string; activeSessionId: string | null }> }>('/api/panes');
    const m = new Map<string, string>();
    for (const p of r.panes ?? []) if (p.activeSessionId) m.set(p.paneId, p.activeSessionId);
    return m;
  }

  /** A closed tab's last screen as size/output steps ([] when its log is gone). */
  async getLastScreen(id: string): Promise<ScreenStep[]> {
    const r = await this.fetchJson<{ steps: ScreenStep[] }>(`/api/sessions/${encodeURIComponent(id)}/last-screen`);
    return r.steps;
  }

  /** One tab's info for the tooltip and 정보 보기 (404 → HttpError: the tab is gone). */
  async getTabInfo(id: string): Promise<TabInfo> {
    return this.fetchJson<TabInfo>(`/api/sessions/${encodeURIComponent(id)}/info`);
  }

  async createSession(req: CreateSessionRequest): Promise<string> {
    const r = await this.fetchJson<{ id: string }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(req),
    }).catch((e: unknown) => { throw liftToolUpdating(e); });
    return r.id;
  }

  async killSession(id: string): Promise<void> {
    await this.fetchJson(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /** Suspend a running session: kills the PTY but keeps the row restorable
   *  (orphaned) — the "세션 닫기" action, distinct from killSession (full
   *  termination → exited). Same effect as 유휴 탭 자동 종료. `reopening`: closed
   *  only to be opened again by the caller; the next app start opens it if not. */
  async suspendSession(id: string, reopening = false): Promise<void> {
    await this.fetchJson(`/api/sessions/${encodeURIComponent(id)}/suspend`, {
      method: 'POST',
      ...(reopening ? { body: JSON.stringify({ reopening }) } : {}),
    });
  }

  /** 세션 닫기 제안 › 세션 닫기: the daemon checks the tab once more, then
   *  closes it or says why not. */
  async acceptStandbyOffer(id: string, since?: number): Promise<StandbyAcceptResult> {
    return this.fetchJson(`/api/standby-offers/${encodeURIComponent(id)}/accept`, {
      method: 'POST',
      body: JSON.stringify(since !== undefined ? { since } : {}),
    });
  }

  /** 세션 닫기 제안 › × / 돌아가기: not offered again until it works again.
   *  `since` names the offer shown, so a late click leaves a newer one. */
  async dismissStandbyOffer(id: string, since?: number): Promise<void> {
    await this.fetchJson(`/api/standby-offers/${encodeURIComponent(id)}/dismiss`, {
      method: 'POST',
      body: JSON.stringify(since !== undefined ? { since } : {}),
    });
  }

  /**
   * Kill the live PTY and immediately respawn in the same cwd with the
   * same tool/command/paneId/tabLabel. Resumes the prior CLI conversation
   * via the tool's resume directive (claude --continue, codex resume --last
   * → shellResolver's `(resumeCmd || bareCmd)` fallback handles missing
   * history). Returns the new session id.
   */
  /**
   * Returns whether each AI CLI (claude/codex/agy/opencode) is currently
   * resolvable on the daemon host's PATH. Used by the UI to grey out
   * tools that aren't installed. `refresh: true` forces a fresh probe
   * (after the user installs a missing tool and clicks Refresh).
   */
  async getToolAvailability(refresh = false): Promise<Record<'claude' | 'codex' | 'agy' | 'opencode', boolean>> {
    const qs = refresh ? '?refresh=true' : '';
    return this.fetchJson(`/api/tools/availability${qs}`);
  }

  /** node / npm / winget on PATH — the CLI install guide's prerequisites. */
  async getToolPrereqs(refresh = false): Promise<ToolPrereqs> {
    const qs = refresh ? '?refresh=true' : '';
    return this.fetchJson(`/api/tools/prereqs${qs}`);
  }

  /** May a second claude tab be opened on a folder that has one (the new tab
   *  would get a conversation id of its own)? Asked when the window that
   *  offers it opens: the daemon says no until it knows claude's version. */
  async getClaudeNewConversation(): Promise<ClaudeNewConversation> {
    return this.fetchJson('/api/tools/claude-new-conversation');
  }

  async getToolVersions(refresh = false): Promise<ToolVersionInfo[]> {
    const qs = refresh ? '?refresh=true' : '';
    const r = await this.fetchJson<{ versions: ToolVersionInfo[] }>(`/api/tools/versions${qs}`);
    return r.versions;
  }

  /**
   * Read the daemon host's clipboard file-drop list (paths the user copied
   * in Explorer). Loopback-only on the server — remote callers get 403,
   * which surfaces here as an HttpError the caller should treat as "not
   * available, fall back to the toast hint".
   */
  async getClipboardFilePaths(): Promise<string[]> {
    const r = await this.fetchJson<{ paths: string[] }>('/api/clipboard/file-paths');
    return r.paths;
  }

  /** Background-update one CLI via the daemon. Throws HttpError whose message
   *  is 'sessions-running' (409) when live sessions use the tool and force
   *  was not set. */
  async updateTool(tool: string, force = false): Promise<{ ok: true; version: string | null }> {
    return this.fetchJson('/api/tools/update', {
      method: 'POST',
      body: JSON.stringify({ tool, ...(force ? { force } : {}) }),
    });
  }

  async restartSession(
    id: string,
    dim: { cols: number; rows: number },
    opts: { yoloMode?: boolean } = {},
  ): Promise<string> {
    const r = await this.fetchJson<{ id: string }>(
      `/api/sessions/${encodeURIComponent(id)}/restart`,
      {
        method: 'POST',
        body: JSON.stringify({ cols: dim.cols, rows: dim.rows, yoloMode: opts.yoloMode }),
      },
    ).catch((e: unknown) => { throw liftToolUpdating(e); });
    return r.id;
  }

  /** 이 CLI 기본모델 변경: set a tab's model and effort (null = the CLI's default). A
   *  running tab is restarted on its conversation and answers with its new
   *  id; one with no process only has the values saved and keeps its id.
   *  A ToolUpdatingError before anything was stopped. */
  async setTabModel(
    id: string,
    body: { model: string | null; effort: string | null; cols: number; rows: number },
  ): Promise<{ id: string }> {
    return this.fetchJson<{ id: string }>(`/api/sessions/${encodeURIComponent(id)}/model`, {
      method: 'POST',
      body: JSON.stringify(body),
    }).catch((e: unknown) => { throw liftToolUpdating(e); });
  }

  /** The models a CLI offers (고르기 창). Always answers: a failure comes as
   *  an empty list with `error`. `refresh`: read it again, not the kept one. */
  async listModels(tool: string, refresh = false): Promise<ModelList> {
    return this.fetchJson<ModelList>(`/api/models/${encodeURIComponent(tool)}${refresh ? '?refresh=1' : ''}`);
  }

  async resize(id: string, cols: number, rows: number): Promise<void> {
    await this.fetchJson(`/api/sessions/${encodeURIComponent(id)}/resize`, {
      method: 'POST',
      body: JSON.stringify({ cols, rows }),
    });
  }

  async pendingRestore(): Promise<RestoreOffer[]> {
    const r = await this.fetchJson<{ offers: RestoreOffer[] }>('/api/sessions/pending-restore');
    return r.offers;
  }

  async acceptRestore(
    id: string,
    dim: { cols: number; rows: number },
    opts: { yoloMode?: boolean } = {},
  ): Promise<string> {
    const r = await this.fetchJson<{ newId: string }>('/api/sessions/accept-restore', {
      method: 'POST',
      body: JSON.stringify({ id, cols: dim.cols, rows: dim.rows, yoloMode: opts.yoloMode }),
    }).catch((e: unknown) => { throw liftToolUpdating(e); });
    return r.newId;
  }

  async discardRestore(id: string): Promise<void> {
    await this.fetchJson('/api/sessions/discard-restore', {
      method: 'POST',
      body: JSON.stringify({ id }),
    });
  }

  async getSettings(): Promise<SettingsSnapshot> {
    return this.fetchJson('/api/settings');
  }

  async updateSettings(patch: Partial<UserSettings>): Promise<SettingsUpdateResult> {
    return this.fetchJson<SettingsUpdateResult>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
  }

  async getHistory(tool?: Tool): Promise<HistoryEntry[]> {
    const url = tool ? `/api/history?tool=${encodeURIComponent(tool)}` : '/api/history';
    const r = await this.fetchJson<{ history: HistoryEntry[] }>(url);
    return r.history;
  }

  async addHistory(entry: HistoryEntry): Promise<void> {
    await this.fetchJson('/api/history', {
      method: 'POST',
      body: JSON.stringify(entry),
    });
  }

  async deleteHistory(tool: Tool, path: string): Promise<void> {
    await this.fetchJson('/api/history', {
      method: 'DELETE',
      body: JSON.stringify({ tool, path }),
    });
  }

  async renameSession(id: string, label: string): Promise<void> {
    await this.fetchJson(`/api/sessions/${encodeURIComponent(id)}/rename`, {
      method: 'POST',
      body: JSON.stringify({ label }),
    });
  }

  async pinSession(id: string, pinned: boolean): Promise<void> {
    await this.fetchJson(`/api/sessions/${encodeURIComponent(id)}/pin`, {
      method: 'POST',
      body: JSON.stringify({ pinned }),
    });
  }

  /** 탭 메모: blank clears it. */
  async setSessionNote(id: string, note: string): Promise<void> {
    await this.fetchJson(`/api/sessions/${encodeURIComponent(id)}/note`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    });
  }

  // ─── 세로탭 그룹 ─────────────────────────────────────────────────────
  async listGroups(): Promise<{ groups: TabGroupDto[]; screen: string | null }> {
    return this.fetchJson('/api/groups');
  }

  async createGroup(name: string, layout: TabGroupDto['layout'], color?: string): Promise<TabGroupDto> {
    const r = await this.fetchJson<{ group: TabGroupDto }>('/api/groups', {
      method: 'POST', body: JSON.stringify(color ? { name, layout, color } : { name, layout }),
    });
    return r.group;
  }

  async updateGroup(id: string, patch: Partial<Omit<TabGroupDto, 'id'>>): Promise<void> {
    await this.fetchJson(`/api/groups/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
  }

  async deleteGroup(id: string): Promise<void> {
    await this.fetchJson(`/api/groups/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async setGroupView(screen: string | null, visible: string[]): Promise<void> {
    await this.fetchJson('/api/groups/view', { method: 'PUT', body: JSON.stringify({ screen, visible }) });
  }

  async applyGroupMoves(moves: GroupMoveDto[]): Promise<void> {
    await this.fetchJson('/api/sessions/group-moves', { method: 'POST', body: JSON.stringify({ moves }) });
  }

  async movePane(id: string, paneId: string): Promise<void> {
    await this.fetchJson(`/api/sessions/${encodeURIComponent(id)}/move-pane`, {
      method: 'POST',
      body: JSON.stringify({ paneId }),
    });
  }

  async openFolder(id: string): Promise<void> {
    await this.fetchJson(`/api/sessions/${encodeURIComponent(id)}/open-folder`, { method: 'POST' });
  }

  async openLogFolder(id: string): Promise<void> {
    await this.fetchJson(`/api/sessions/${encodeURIComponent(id)}/open-log-folder`, { method: 'POST' });
  }


  /** One CLI's account usage (사용량 패널). The daemon keeps a reading 5
   *  minutes; refresh asks again (at most every 15 s). */
  async getUsage(tool: UsageTool, refresh = false): Promise<UsageReport> {
    return this.fetchJson(`/api/usage/${tool}${refresh ? '?refresh=1' : ''}`);
  }

  async fsList(path?: string): Promise<FsListResponse> {
    const url = path ? `/api/fs/list?path=${encodeURIComponent(path)}` : '/api/fs/list';
    return this.fetchJson(url);
  }

  async listProjectFolders(): Promise<ProjectFoldersResponse> {
    return this.fetchJson('/api/project-folders');
  }

  async getStatusLine(): Promise<StatusLineInfos> {
    return (await this.fetchJson<{ info: StatusLineInfos }>('/api/statusline')).info;
  }

  /** `action`: write the preset, or put back what was there before it. */
  async statusLine(action: 'apply' | 'revert', tool: StatusLineTool): Promise<StatusLineInfos> {
    const r = await this.fetchJson<{ info: StatusLineInfos }>(`/api/statusline/${action}`, {
      method: 'POST', body: JSON.stringify({ tool }),
    });
    return r.info;
  }

  async openProjectFolder(path: string): Promise<void> {
    await this.fetchJson('/api/project-folders/open', { method: 'POST', body: JSON.stringify({ path }) });
  }

  // ─── 공통 지침 (global instruction files) ───────────────────────────────

  /** Every CLI's instruction files, plus where saves keep the old content. */
  async listAgentRules(): Promise<{ tools: Record<AgentRulesTool, AgentRulesFileInfo[]>; backupDir: string }> {
    return this.fetchJson('/api/agent-rules');
  }

  async openAgentRulesBackups(): Promise<void> {
    await this.fetchJson('/api/agent-rules/open-backups', { method: 'POST' });
  }

  async readAgentRules(tool: AgentRulesTool, id: string): Promise<AgentRulesDoc> {
    return this.fetchJson(`/api/agent-rules/file?tool=${encodeURIComponent(tool)}&id=${encodeURIComponent(id)}`);
  }

  /** Throws HttpError 409 ('changed') when the file changed on disk since
   *  `baseHash` was read — nothing is written then. */
  async saveAgentRules(tool: AgentRulesTool, id: string, content: string, baseHash: string | null): Promise<AgentRulesDoc> {
    const r = await this.fetchJson<{ doc: AgentRulesDoc }>('/api/agent-rules/file', {
      method: 'PUT', body: JSON.stringify({ tool, id, content, baseHash }),
    });
    return r.doc;
  }

  // ─── 스킬 (bundled skills per CLI) ──────────────────────────────────────

  /** `refresh` re-checks which CLIs are installed. */
  async listSkills(refresh = false): Promise<SkillsSnapshot> {
    return this.fetchJson(refresh ? '/api/skills?refresh=1' : '/api/skills');
  }

  /** Install / update / replace. Throws HttpError 409 when the folder changed
   *  since `stateHash` was read; its body carries the fresh snapshot. */
  async skillAction(action: 'apply' | 'remove', tool: SkillTool, stateHash: string): Promise<SkillActionResult> {
    return this.fetchJson(`/api/skills/${action}`, { method: 'POST', body: JSON.stringify({ tool, stateHash }) });
  }

  /** Back up and remove what an older version installed for OpenCode. */
  async cleanupOpencodeSkills(stateHash: string): Promise<SkillActionResult> {
    return this.fetchJson('/api/skills/cleanup-opencode', { method: 'POST', body: JSON.stringify({ stateHash }) });
  }

  async openSkillsBackups(): Promise<void> {
    await this.fetchJson('/api/skills/open-backups', { method: 'POST' });
  }

  async openSkillFolder(tool: SkillTool): Promise<void> {
    await this.fetchJson('/api/skills/open', { method: 'POST', body: JSON.stringify({ tool }) });
  }

  /** 'file' opens it with its default app, 'folder' shows it in Explorer. */
  async openAgentRules(tool: AgentRulesTool, id: string, mode: 'file' | 'folder'): Promise<void> {
    await this.fetchJson('/api/agent-rules/open', { method: 'POST', body: JSON.stringify({ tool, id, mode }) });
  }

  // ─── 예약 작업 (tab schedules; added from a tab by the tab-schedule skill) ───

  async getSchedules(): Promise<ScheduleView[]> {
    return (await this.fetchJson<{ schedules: ScheduleView[] }>('/api/schedules')).schedules;
  }

  /** The run log, newest first. */
  async getScheduleRuns(limit = 100): Promise<ScheduleRunView[]> {
    return (await this.fetchJson<{ runs: ScheduleRunView[] }>(`/api/schedules/runs?limit=${limit}`)).runs;
  }

  async setScheduleEnabled(id: string, enabled: boolean): Promise<ScheduleView> {
    const r = await this.fetchJson<{ schedule: ScheduleView }>(`/api/schedules/${encodeURIComponent(id)}`, {
      method: 'PATCH', body: JSON.stringify({ enabled }),
    });
    return r.schedule;
  }

  /** Throws HttpError 409 while a run of it is under way. */
  async runScheduleNow(id: string): Promise<void> {
    await this.fetchJson(`/api/schedules/${encodeURIComponent(id)}/run`, { method: 'POST' });
  }

  async deleteSchedule(id: string): Promise<void> {
    await this.fetchJson(`/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }
}
