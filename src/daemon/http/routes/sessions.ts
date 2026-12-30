import type { TabInfoState as SessionInfoState, TabInfo as SessionInfo } from '../../../shared/api.js';
import type { FastifyInstance } from 'fastify';
import type { SessionManager, CreateRequest } from '../../session/SessionManager.js';
import {
  detect as detectTools,
  SUPPORTED_AVAILABILITY_TOOLS,
  type AvailabilityTool,
  type ToolAvailability,
} from '../../util/toolAvailability.js';
import { warmCliPath } from '../../util/cliPath.js';
import { updateBlocking } from '../../util/toolUpdateLock.js';
import { SUPPORTED_TOOLS } from '../../config/Config.js';
import { ConversationTitles } from '../../session/conversationTitle.js';
import { CONVERSATION_ID } from '../../session/shellResolver.js';
import { tabModelApplies } from '../../session/tabModel.js';
import { EFFORT_PATTERN, MODEL_PATTERN, isValidEffort, isValidModel } from '../../../shared/tabModel.js';
import type { SessionRow } from '../../types/session.js';
export type { TabInfoState as SessionInfoState, TabInfo as SessionInfo } from '../../../shared/api.js';

export interface SessionRoutesDeps {
  sm: SessionManager;
  /** Inject a stub for tests; production uses the real `detect()`. */
  detectAvailability?: () => Promise<ToolAvailability>;
  /** Tools this install can't open a new tab with (config/Config.ts
   *  retiredTools). Absent = none. */
  retiredTools?: () => readonly string[];
  /** The CLI's title for a conversation (session/conversationTitle.ts).
   *  Tests inject one so they never read the real ~/.claude or ~/.codex. */
  conversationTitle?: (tool: string, id: string, cwd: string) => Promise<string | null>;
}

const CONVERSATION_TOOLS: readonly string[] = ['claude', 'codex', 'agy'];

/** The name a command runs: `"C:\npm dir\codex.cmd"` → `codex`. */
function cliName(command: string): string {
  const bare = command.trim().replace(/^"+|"+$/g, '');
  return (bare.split(/[\\/]/).pop() ?? bare).replace(/\.(cmd|exe|bat|ps1)$/i, '').toLowerCase();
}

/** An AI-only install's new tab: a tool it has, spelled as such (`SHELL`
 *  would still start cmd), running that tool — the app never sends another
 *  `command`, and one would start whatever it names. */
function opensAiTool(tool: string, command: string | null | undefined, retired: readonly string[]): boolean {
  if (!(SUPPORTED_TOOLS as readonly string[]).includes(tool) || retired.includes(tool)) return false;
  return !command || cliName(command) === tool;
}

function stateOf(sm: SessionManager, row: SessionRow): SessionInfoState {
  if (row.status === 'running') {
    const cli = sm.cliState(row.id);
    if (cli === 'starting') return 'starting';
    if (cli === 'gone') return 'cli-gone';
    return 'running';
  }
  if (row.status === 'orphaned') return 'closed';
  return 'exited';
}

export function registerSessionRoutes(f: FastifyInstance, deps: SessionRoutesDeps): void {
  const { sm } = deps;
  const detectFn = deps.detectAvailability ?? detectTools;
  const titleOf = deps.conversationTitle ?? ((tool, id, cwd) => defaultTitles().lookup(tool, id, cwd));

  f.get('/api/sessions', async () => ({ sessions: sm.list() }));

  f.get<{ Params: { id: string } }>('/api/sessions/:id', async (req, reply) => {
    const row = sm.get(req.params.id);
    if (!row) return reply.code(404).send({ error: 'not found' });
    return row;
  });

  // 탭 정보 (tooltip and 정보 보기): read when asked, never pushed. The
  // title is looked up in the CLI's own files only for a tab whose
  // conversation id the app knows.
  f.get<{ Params: { id: string } }>('/api/sessions/:id/info', async (req, reply) => {
    const row = sm.get(req.params.id);
    const logDir = row ? sm.logDirOf(row.id) : null;
    if (!row || logDir === null) return reply.code(404).send({ error: 'not found' });
    const tool: string = row.tool;
    let conversation: SessionInfo['conversation'] = null;
    if (CONVERSATION_TOOLS.includes(tool)) {
      // The id the app tracks for the tab, as it is: not conversationOf, which
      // is the rule for reopening (it says null when the user's own flags,
      // --continue and the like, choose the conversation).
      const id = row.cliSessionId && CONVERSATION_ID.test(row.cliSessionId) ? row.cliSessionId : null;
      conversation = { id, title: id ? await titleOf(tool, id, row.cwd).catch(() => null) : null };
    }
    const info: SessionInfo = {
      id: row.id,
      tabLabel: row.tabLabel,
      tool,
      command: row.command,
      profile: row.profile,
      cwd: row.cwd,
      state: stateOf(sm, row),
      createdAt: row.createdAt,
      lastSeenAt: row.lastSeenAt,
      logDir,
      conversation,
    };
    return info;
  });

  // A closed tab's last screen, for the faint picture behind "다시 열기".
  f.get<{ Params: { id: string } }>('/api/sessions/:id/last-screen', async (req, reply) => {
    const steps = sm.lastScreen(req.params.id);
    if (!steps) return reply.code(404).send({ error: 'not found' });
    return { steps };
  });

  // The body has no schema of its own (the client sends what CreateRequest
  // names); only model and effort are checked here, and they end up on a
  // cmd.exe line. A schema without additionalProperties leaves the rest alone.
  f.post<{ Body: CreateRequest }>('/api/sessions', {
    schema: {
      body: {
        type: 'object',
        properties: {
          model: { type: ['string', 'null'], pattern: MODEL_PATTERN },
          effort: { type: ['string', 'null'], pattern: EFFORT_PATTERN },
        },
      },
    },
  }, async (req, reply) => {
    // Bail before spawn if the tool isn't on PATH — the UI surfaces this as
    // a "install required" dialog instead of a dead tab with cmd error.
    // Only enforced for the four AI CLIs (shell/cursor/opencode-fallback
    // don't appear in SUPPORTED_AVAILABILITY_TOOLS so they pass through).
    const tool = req.body.tool;
    if (req.body.effort != null && !isValidEffort(tool, req.body.effort)) {
      return reply.code(400).send({ error: `${tool}은(는) '${req.body.effort}' 강도를 지원하지 않습니다` });
    }
    // An AI-only install has no cmd/PowerShell, Cursor or OpenCode tab. Only
    // a new tab comes through here: restore, 탭 다시 시작 and a schedule's
    // reopen start their row's tool inside SessionManager, so a tab already
    // in the database keeps working.
    const retired = deps.retiredTools?.() ?? [];
    if (retired.length > 0 && !opensAiTool(tool, req.body.command, retired)) {
      return reply.code(409).send({ error: 'tool-retired', tool });
    }
    // Checked first too: a first install has no shim on PATH yet, and the
    // tab would be refused as not installed instead.
    let updating = updateBlocking(tool, req.body.command);
    if (updating) return reply.code(409).send({ error: 'tool-updating', tool: updating });
    if ((SUPPORTED_AVAILABILITY_TOOLS as readonly string[]).includes(tool)) {
      const avail = await detectFn();
      if (!avail[tool as AvailabilityTool]) {
        return reply.code(409).send({ error: 'not-installed', tool });
      }
    }
    // Find the CLI's full path now, while waiting is allowed: the start
    // itself is synchronous (see util/cliPath.ts).
    await warmCliPath(req.body.command ?? tool);
    // Again after the last await, right before the synchronous start.
    updating = updateBlocking(tool, req.body.command);
    if (updating) return reply.code(409).send({ error: 'tool-updating', tool: updating });
    const id = sm.create(req.body);
    return { id };
  });

  f.delete<{ Params: { id: string } }>('/api/sessions/:id', async (req) => {
    sm.kill(req.params.id);
    return { ok: true };
  });

  // Not called by the app (input goes over the stream): types into a tab of a
  // developer daemon or a test VM.
  f.post<{ Params: { id: string }; Body: { data: string } }>(
    '/api/sessions/:id/input',
    async (req) => {
      sm.write(req.params.id, req.body.data);
      return { ok: true };
    },
  );

  // The body schemas below match what httpClient.ts sends. Extra fields are
  // stripped by Fastify's default ajv (removeAdditional), not refused.
  f.post<{ Params: { id: string }; Body: { cols: number; rows: number } }>(
    '/api/sessions/:id/resize',
    {
      schema: {
        body: {
          type: 'object', additionalProperties: false, required: ['cols', 'rows'],
          properties: { cols: { type: 'number' }, rows: { type: 'number' } },
        },
      },
    },
    async (req) => {
      sm.resize(req.params.id, req.body.cols, req.body.rows);
      return { ok: true };
    },
  );

  f.post<{ Params: { id: string }; Body: { label: string } }>(
    '/api/sessions/:id/rename',
    {
      schema: {
        body: {
          type: 'object', additionalProperties: false, required: ['label'],
          properties: { label: { type: 'string' } },
        },
      },
    },
    async (req, reply) => {
      try { sm.rename(req.params.id, req.body.label); return { ok: true }; }
      catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
    },
  );

  f.post<{ Params: { id: string }; Body: { pinned: boolean } }>(
    '/api/sessions/:id/pin',
    {
      schema: {
        body: {
          type: 'object', additionalProperties: false, required: ['pinned'],
          properties: { pinned: { type: 'boolean' } },
        },
      },
    },
    async (req) => { sm.setPinned(req.params.id, req.body.pinned); return { ok: true }; },
  );

  f.post<{ Params: { id: string }; Body: { note: string } }>(
    '/api/sessions/:id/note',
    {
      schema: {
        body: {
          type: 'object', additionalProperties: false, required: ['note'],
          properties: { note: { type: 'string' } },
        },
      },
    },
    async (req, reply) => {
      try { sm.setNote(req.params.id, req.body.note); return { ok: true }; }
      catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
    },
  );

  f.post<{ Params: { id: string }; Body: { paneId: string } }>(
    '/api/sessions/:id/move-pane',
    {
      schema: {
        body: {
          type: 'object', additionalProperties: false, required: ['paneId'],
          properties: { paneId: { type: 'string' } },
        },
      },
    },
    async (req) => { sm.movePane(req.params.id, req.body.paneId); return { ok: true }; },
  );

  f.post<{ Params: { id: string } }>(
    '/api/sessions/:id/open-folder',
    async (req, reply) => {
      const r = sm.openFolder(req.params.id);
      if (!r.ok) return reply.code(409).send({ error: r.reason ?? 'cannot open' });
      return { ok: true };
    },
  );

  f.post<{ Params: { id: string } }>(
    '/api/sessions/:id/open-log-folder',
    async (req, reply) => {
      const r = sm.openLogFolder(req.params.id);
      if (!r.ok) return reply.code(409).send({ error: r.reason ?? 'cannot open' });
      return { ok: true };
    },
  );

  // "탭 다시 시작" — kill the live PTY and respawn in the same cwd with the
  // same metadata. Body carries the current pane cell dimensions and yolo
  // flag because the new PTY needs them at spawn (resize comes later via
  // ResizeObserver but the first paint should be correctly sized).
  f.post<{ Params: { id: string }; Body: { cols: number; rows: number; yoloMode?: boolean | null } }>(
    '/api/sessions/:id/restart',
    {
      schema: {
        body: {
          type: 'object', additionalProperties: false, required: ['cols', 'rows'],
          properties: {
            cols: { type: 'number' }, rows: { type: 'number' },
            yoloMode: { type: ['boolean', 'null'] },
          },
        },
      },
    },
    async (req, reply) => {
      const old = sm.get(req.params.id);
      if (old) await warmCliPath(old.command ?? old.tool);
      // The CLI's files are being replaced: leave the running tab as it is.
      const updating = old ? updateBlocking(old.tool, old.command) : null;
      if (updating) return reply.code(409).send({ error: 'tool-updating', tool: updating });
      const { cols, rows, yoloMode } = req.body;
      const newId = sm.restart(req.params.id, { cols, rows, ...(yoloMode == null ? {} : { yoloMode }) });
      if (newId === null) {
        return reply.code(404).send({ error: 'session not running' });
      }
      return { id: newId };
    },
  );

  // 이 CLI 기본모델 변경: a running tab restarts on its own conversation with the new
  // model and effort (the old row keeps its own until the new tab is up); a
  // tab that isn't running only has its row changed, the next open applies it.
  // null = the CLI's default. Body carries the pane size like restart's.
  f.post<{ Params: { id: string }; Body: { model: string | null; effort: string | null; cols: number; rows: number } }>(
    '/api/sessions/:id/model',
    {
      schema: {
        body: {
          type: 'object', additionalProperties: false, required: ['model', 'effort', 'cols', 'rows'],
          properties: {
            model: { type: ['string', 'null'], pattern: MODEL_PATTERN },
            effort: { type: ['string', 'null'], pattern: EFFORT_PATTERN },
            cols: { type: 'number' }, rows: { type: 'number' },
          },
        },
      },
    },
    async (req, reply) => {
      const old = sm.get(req.params.id);
      if (!old) return reply.code(404).send({ error: 'not found' });
      const { model, effort, cols, rows } = req.body;
      if (!tabModelApplies(old.tool, old.command)) {
        return reply.code(400).send({ error: '이 탭은 모델을 바꿀 수 없습니다. AI CLI를 그대로 실행한 탭만 됩니다.' });
      }
      if (model !== null && !isValidModel(model)) {
        return reply.code(400).send({ error: `모델 이름이 올바르지 않습니다: ${model}` });
      }
      if (effort !== null && !isValidEffort(old.tool, effort)) {
        return reply.code(400).send({ error: `${old.tool}은(는) '${effort}' 강도를 지원하지 않습니다` });
      }
      // An id that was already replaced (a second change in a row, or two at
      // once): the tab that took its place runs on what the first change set.
      // The same values are done; other values are not, and saying 200 would
      // lose them.
      const replaced = sm.replacementOf(old.id);
      if (replaced) {
        const now = sm.get(replaced);
        if (now && now.model === model && now.effort === effort) return { id: replaced };
        return reply.code(409).send({ error: 'tab-replaced' });
      }
      if (old.status !== 'running') {
        if (!sm.setTabModel(old.id, model, effort)) return reply.code(404).send({ error: 'not found' });
        return { id: old.id };
      }
      // Same as restart: find the CLI now, and leave the tab as it is while
      // the CLI's files are being replaced.
      await warmCliPath(old.command ?? old.tool);
      const updating = updateBlocking(old.tool, old.command);
      if (updating) return reply.code(409).send({ error: 'tool-updating', tool: updating });
      const newId = sm.restart(old.id, { cols, rows }, 'client', { model, effort });
      if (newId === null) {
        // Replaced while the CLI path was looked up, by other values.
        if (sm.replacementOf(old.id)) return reply.code(409).send({ error: 'tab-replaced' });
        return reply.code(404).send({ error: 'session not running' });
      }
      return { id: newId };
    },
  );

  // "세션 닫기" — suspend the live PTY but keep the row restorable (orphaned),
  // as 유휴 탭 자동 종료 does. Distinct from DELETE (kill → exited): the tab
  // stays as a faded "click to restore" placeholder. `reopening`: the caller
  // opens it again itself (CLI update), so if it can't, the next app start does.
  f.post<{ Params: { id: string }; Body: { reopening?: boolean } | null }>(
    '/api/sessions/:id/suspend',
    async (req, reply) => {
      const row = sm.get(req.params.id);
      if (!row) return reply.code(404).send({ error: 'not found' });
      if (row.status !== 'running') return reply.code(409).send({ error: 'session not running' });
      sm.suspend(req.params.id, req.body?.reopening === true ? 'restart' : 'close');
      return { ok: true };
    },
  );
}

let titles: ConversationTitles | null = null;
/** One reader for the process: it holds the file cache. */
function defaultTitles(): ConversationTitles {
  titles ??= new ConversationTitles();
  return titles;
}
