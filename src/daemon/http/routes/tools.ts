import type { FastifyInstance } from 'fastify';
import { detect, invalidate as invalidateAvailability, realDeps as availabilityDeps } from '../../util/toolAvailability.js';
import { execFile } from 'node:child_process';
import { refreshPath, withFreshPath } from '../../util/freshPath.js';
import {
  detectVersions, invalidate as invalidateVersions, probesSettled, versionsWithoutProbing,
  NPM_PACKAGES, VERSIONED_TOOLS, type VersionedTool,
} from '../../util/toolVersions.js';
import { guardedNpmUpdate, type GuardedResult } from '../../util/npmUpdateGuard.js';
import { cliInstallsBlocked } from '../../util/cliAutoUpdate.js';
import { helperCwd } from '../../util/systemRoot.js';
import { beginToolUpdate, endToolUpdate, toolBeingUpdated } from '../../util/toolUpdateLock.js';
import { usageSettled } from '../../usage/usageService.js';
import { invalidateModels, modelsSettled } from '../../models/modelService.js';
import type { SessionManager } from '../../session/SessionManager.js';
import type { ClaudeNewConversation } from '../../../shared/api.js';

export interface ToolsRoutesDeps {
  sm: SessionManager;
  /** CLIs this install doesn't have (config retiredTools): never installed.
   *  Absent = none. */
  retiredTools?: () => readonly string[];
  /** Test seams for /api/tools/update (detect: also /api/tools/versions);
   *  production uses the real ones. */
  update?: {
    blocked?: () => boolean;
    detect?: typeof detectVersions;
    install?: (pkg: string) => Promise<GuardedResult>;
  };
}

/** `node --version` on the refreshed PATH (a Node.js installed after the
 *  app started is found too). null when it can't be read. */
function readNodeVersion(): Promise<string | null> {
  return new Promise((resolve) => {
    // cwd: a bare name is also looked up in the current folder first.
    execFile('node', ['--version'], { timeout: 5000, windowsHide: true, env: withFreshPath(process.env), cwd: helperCwd() },
      (err, stdout) => {
        const v = String(stdout ?? '').trim();
        resolve(!err && /^v\d+\.\d+\.\d+/.test(v) ? v : null);
      });
  });
}

export function registerToolsRoutes(f: FastifyInstance, deps: ToolsRoutesDeps): void {
  f.get<{ Querystring: { refresh?: string } }>(
    '/api/tools/availability',
    async (req) => {
      if (req.query.refresh === 'true') {
        // User-triggered refresh (e.g. after installing a CLI) gets an
        // immediate re-read instead of waiting for the background
        // PATH_REFRESH_INTERVAL_MS tick in app.ts.
        await refreshPath();
        invalidateAvailability();
      }
      return detect();
    },
  );

  // 같은 폴더에 claude 탭 하나 더: asked when the window opens (never cached
  // client-side: the answer is false until the version is known, and the
  // first ask starts the probe that makes it true).
  f.get('/api/tools/claude-new-conversation', async (): Promise<ClaudeNewConversation> => deps.sm.claudeNewConversation());

  // Prerequisites the install guide checks before showing `npm install -g`
  // (a fresh PC may not even have Node.js). winget decides whether the
  // guide can offer a one-line Node.js install or only the download page.
  f.get<{ Querystring: { refresh?: string } }>('/api/tools/prereqs', async (req) => {
    if (req.query.refresh === 'true') await refreshPath();
    const [node, npm, winget] = await Promise.all(
      ['node', 'npm', 'winget'].map((n) => availabilityDeps.exists(n).catch(() => false)),
    );
    const nodeVersion = node ? await readNodeVersion() : null;
    return { node, npm, winget, nodeVersion };
  });

  f.get<{ Querystring: { refresh?: string } }>('/api/tools/versions', async (req) => {
    // Mid-install, `<cli> --version` would start the CLI whose files npm is
    // replacing: answer from the probe already running or the last result.
    // Checked again after the await (an update may have begun meanwhile).
    const installing = (): boolean => toolBeingUpdated() !== null;
    if (!installing() && req.query.refresh === 'true') {
      // Same as availability: re-read the registry PATH first so a CLI
      // installed after daemon start shows a version instead of 미설치.
      await refreshPath();
      if (!installing()) invalidateVersions();
    }
    if (installing()) return { versions: await versionsWithoutProbing() };
    return { versions: await (deps.update?.detect ?? detectVersions)() };
  });

  f.post<{ Body: { tool: VersionedTool; force?: boolean } }>(
    '/api/tools/update',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['tool'],
          properties: {
            tool: { type: 'string', enum: [...VERSIONED_TOOLS] },
            force: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      const { tool, force } = req.body;
      const blocked = deps.update?.blocked ?? cliInstallsBlocked;
      const detect = deps.update?.detect ?? detectVersions;
      const install = deps.update?.install ?? ((p: string) => guardedNpmUpdate(p));
      // Tests, the sandboxes, a build: never npm-install the real global CLIs.
      if (blocked()) {
        return reply.code(403).send({ error: 'updates-disabled' });
      }
      // An AI-only install has no OpenCode; its version row is empty (never
      // probed), so this would otherwise look like a first install.
      if (deps.retiredTools?.().includes(tool)) {
        return reply.code(409).send({ error: 'tool-retired', tool });
      }
      const pkg = NPM_PACKAGES[tool];
      if (!pkg) {
        return reply.code(400).send({ error: 'no-update-source', tool });
      }
      // Taken before the first await: two clicks that both passed this check
      // while the version probe ran would otherwise both install. Also keeps
      // tabs of this CLI from starting until the install is done (sessions /
      // restore routes).
      if (!beginToolUpdate(tool)) {
        return reply.code(429).send({ error: 'update-in-progress', tool: toolBeingUpdated() });
      }
      try {
        // A first install (onboarding's 설치) goes through. An installed copy
        // that npm doesn't own updates itself — installing over npm would add a
        // second copy, not update the one that runs. Read fresh: the cached
        // versions can be up to 30 minutes old.
        invalidateVersions();
        const installed = (await detect()).find((v) => v.tool === tool);
        if (installed?.current && installed.managed !== 'npm') {
          return reply.code(409).send({ error: 'not-npm-install', path: installed.path });
        }
        // A version probe started before the lock (설정 opened a moment ago)
        // may still be running `<cli> --version`, and a usage reading may be
        // running the CLI itself (agy's), as may a model list (agy's,
        // opencode's): let them end first.
        await probesSettled();
        await usageSettled(tool);
        await modelsSettled(tool);
        if (!force) {
          const running = deps.sm.list().filter((s) => s.status === 'running' && s.tool === tool);
          if (running.length > 0) {
            return reply.code(409).send({ error: 'sessions-running', count: running.length });
          }
        }
        const result = await install(pkg);
        if (!result.ok && result.reason === 'in-use') {
          // Running outside this app's tabs (or not exited yet): installing
          // over a locked binary is what corrupts it, so refuse.
          return reply.code(409).send({ error: 'binary-in-use', detail: result.detail });
        }
        if (!result.ok && result.reason === 'unverified') {
          // Whether it runs couldn't be checked — same risk, same refusal.
          return reply.code(409).send({ error: 'cannot-verify', detail: result.detail });
        }
        if (!result.ok && result.reason === 'no-npm-root') {
          // npm's global folder is unknown: nothing could be checked.
          return reply.code(409).send({ error: 'npm-root-unknown', detail: result.detail });
        }
        if (!result.ok) {
          return reply.code(500).send({ error: 'update-failed', detail: result.detail });
        }
        invalidateVersions();
        // The new version may offer other models than the list kept before.
        invalidateModels(tool);
        const versions = await detect();
        const entry = versions.find((v) => v.tool === tool);
        return { ok: true, version: entry?.current ?? null };
      } finally {
        endToolUpdate(tool);
      }
    },
  );
}
