import Fastify, { type FastifyInstance } from 'fastify';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { getWindowsBuildNumber } from '../util/windowsBuild.js';
import { retiredTools, type ConfigData } from '../config/Config.js';
import type { SessionManager } from '../session/SessionManager.js';
import type { RestorePlanner } from '../lifecycle/RestorePlanner.js';
import type { MetadataStore } from '../store/MetadataStore.js';
import { isLoopback } from './auth.js';
import { registerRestoreRoutes } from './routes/restore.js';
import { registerSessionRoutes, type SessionRoutesDeps } from './routes/sessions.js';
import { registerPanesRoutes } from './routes/panes.js';
import { registerGroupRoutes, GroupView } from './routes/groups.js';
import { registerHistoryRoutes } from './routes/history.js';
import type { CliUpdateNotice } from '../util/cliUpdateNotice.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerFsRoutes } from './routes/fs.js';
import { registerProjectFolderRoutes } from './routes/projectFolders.js';
import { registerStatusLineRoutes } from './routes/statusLine.js';
import { registerAgentRulesRoutes } from './routes/agentRules.js';
import { registerSkillsRoutes, type SkillsRoutesDeps } from './routes/skills.js';
import { findSkillsBundle } from '../util/skills.js';
import { registerResourceRoutes } from './routes/resources.js';
import { registerUsageRoutes } from './routes/usage.js';
import { registerModelRoutes } from './routes/models.js';
import { registerToolsRoutes } from './routes/tools.js';
import { registerClipboardRoutes } from './routes/clipboard.js';
import { registerScheduleRoutes } from './routes/schedules.js';
import { registerRemoteRoutes, type RemoteRoutesApi } from './routes/remote.js';
import { registerStandbyOfferRoutes, type StandbyOffersApi } from './routes/standbyOffers.js';
import type { StorageStatusSource } from '../ws/gateway.js';
import type { ScheduleService } from '../schedule/ScheduleService.js';


const __dirname = dirname(fileURLToPath(import.meta.url));
/** Built SPA (`npm run build:web`). In the Electron bundle it sits next to
 *  the bundle dir (build/electron/web, copied by electron.vite.config.ts);
 *  running from source (the tests) it is <repo>/build/web. */
const WEB_DIST_CANDIDATES = [
  join(__dirname, '..', 'web'),
  join(__dirname, '..', '..', '..', 'build', 'web'),
];
export const WEB_DIST = WEB_DIST_CANDIDATES.find((p) => existsSync(p)) ?? WEB_DIST_CANDIDATES[1]!;

export interface ServerDeps {
  config: ConfigData;
  configPath: string;
  sm: SessionManager;
  planner: RestorePlanner;
  store: MetadataStore;
  /** Daemon version string returned by /api/health. Tests can omit. */
  version?: string;
  /** Override for the Windows build number reported by /api/health. Tests
   *  inject a fixed value; production omits it (reads the real os.release()). */
  getWindowsBuild?: () => number | null;
  /** Data-folder reachability. While unreachable, new/restored tabs are
   *  refused with 503 'data-unreachable'. Tests can omit. */
  storage?: StorageStatusSource;
  /** The host app's own process ids, for the 실행 중인 세션 panel. */
  appProcessIds?: () => number[];
  /** 세로탭 그룹: the tabs on screen, shared with the idle-suspend monitor. */
  groupView?: GroupView;
  /** This start's one-time CLI update notice (util/cliUpdateNotice.ts). */
  cliUpdateNotice?: CliUpdateNotice;
  /** CLI 상태 신호 is on but aie-signal.exe is gone (CliSignalSetup.exeMissing). */
  cliSignalsMissing?: () => boolean;
  /** Settings › 스킬: tests point these at temp folders. Production finds
   *  the bundled skills and uses the real CLI folders. */
  skills?: Partial<SkillsRoutesDeps>;
  /** Tab schedules: the top-bar panel's routes and the stream's notices.
   *  Tests can omit (no /api/schedules then). */
  schedules?: ScheduleService;
  /** Settings › 원격 웹 (/api/remote). Tests can omit (no /api/remote then). */
  remoteWeb?: RemoteRoutesApi;
  /** 대기 전환 방식 확인 후: the card's /api/standby-offers routes. Tests can omit (no routes then). */
  standbyOffers?: StandbyOffersApi;
  /** The CLI's title of a conversation, for GET /api/sessions/:id/info.
   *  Tests inject one; production reads the CLIs' own files. */
  conversationTitle?: SessionRoutesDeps['conversationTitle'];
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const f = Fastify({ logger: false });
  const startedAt = Date.now();
  const version = deps.version ?? 'unknown';
  // Nothing listens: every request arrives through server.inject from the
  // Electron main process (remoteAddress 127.0.0.1). Anything else is refused
  // outright, should a listener ever be added — there is no token.
  f.addHook('onRequest', async (req, reply) => {
    if (!isLoopback(req.ip)) {
      reply.code(403).send({ error: 'loopback only' });
      return;
    }
    // Spawning a tab while the data folder is gone only stacks up dead tabs
    // (the session log and DB writes all fail) — refuse until it is back.
    if (req.method === 'POST' && deps.storage && !deps.storage.status().ok) {
      const path = req.url.split('?')[0];
      if (path === '/api/sessions' || path === '/api/sessions/accept-restore') {
        reply.code(503).send({ error: 'data-unreachable' });
      }
    }
  });

  f.get('/api/health', async () => ({
    ok: true,
    version,
    pid: process.pid,
    uptimeMs: Date.now() - startedAt,
    // Lets the client configure xterm's `windowsPty` compensation for
    // ConPTY's line-wrap quirks — see util/windowsBuild.ts. null off-Windows.
    windowsBuild: (deps.getWindowsBuild ?? getWindowsBuildNumber)(),
  }));

  registerRestoreRoutes(f, { sm: deps.sm, planner: deps.planner });
  registerSessionRoutes(f, {
    sm: deps.sm,
    retiredTools: () => retiredTools(deps.config),
    ...(deps.conversationTitle ? { conversationTitle: deps.conversationTitle } : {}),
  });
  registerResourceRoutes(f, { sm: deps.sm, ...(deps.appProcessIds ? { appProcessIds: deps.appProcessIds } : {}) });
  registerPanesRoutes(f, { store: deps.store });
  registerGroupRoutes(f, { store: deps.store, sm: deps.sm, view: deps.groupView ?? new GroupView() });
  registerHistoryRoutes(f, { store: deps.store });
  registerSettingsRoutes(f, {
    configPath: deps.configPath,
    config: deps.config,
    onDataPathChanged: () => { void deps.storage?.check?.(); },
    ...(deps.cliUpdateNotice ? { cliUpdateNotice: deps.cliUpdateNotice } : {}),
    ...(deps.cliSignalsMissing ? { cliSignalsMissing: deps.cliSignalsMissing } : {}),
  });
  registerFsRoutes(f);
  registerProjectFolderRoutes(f, { config: deps.config });
  registerStatusLineRoutes(f);
  registerAgentRulesRoutes(f, { backupDir: join(dirname(deps.configPath), 'backups', 'agent-rules') });
  registerSkillsRoutes(f, {
    bundleDir: deps.skills?.bundleDir !== undefined ? deps.skills.bundleDir : findSkillsBundle(),
    backupDir: deps.skills?.backupDir ?? join(dirname(deps.configPath), 'backups', 'skills'),
    ...(deps.skills?.paths ? { paths: deps.skills.paths } : {}),
    ...(deps.skills?.availability ? { availability: deps.skills.availability } : {}),
  });
  registerUsageRoutes(f);
  registerModelRoutes(f);
  registerToolsRoutes(f, { sm: deps.sm, retiredTools: () => retiredTools(deps.config) });
  registerClipboardRoutes(f);
  if (deps.schedules) registerScheduleRoutes(f, { schedules: deps.schedules });
  if (deps.remoteWeb) registerRemoteRoutes(f, { remoteWeb: deps.remoteWeb });
  if (deps.standbyOffers) registerStandbyOfferRoutes(f, { offers: deps.standbyOffers });

  return f;
}
