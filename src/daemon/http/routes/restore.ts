import type { FastifyInstance } from 'fastify';
import type { SessionManager } from '../../session/SessionManager.js';
import type { RestorePlanner } from '../../lifecycle/RestorePlanner.js';
import { warmCliPath } from '../../util/cliPath.js';
import { updateBlocking } from '../../util/toolUpdateLock.js';

export function registerRestoreRoutes(
  f: FastifyInstance,
  deps: { sm: SessionManager; planner: RestorePlanner },
): void {
  f.get('/api/sessions/pending-restore', async () => ({
    offers: deps.planner.compute(),
  }));

  f.post<{ Body: { id: string; cols: number; rows: number; yoloMode?: boolean } }>(
    '/api/sessions/accept-restore',
    async (req, reply) => {
      const dim: { cols: number; rows: number; yoloMode?: boolean } = {
        cols: req.body.cols,
        rows: req.body.rows,
      };
      if (req.body.yoloMode !== undefined) dim.yoloMode = req.body.yoloMode;
      // The CLI's full path, found before the synchronous start (util/cliPath.ts).
      const old = deps.sm.get(req.body.id);
      if (old) await warmCliPath(old.command ?? old.tool);
      // Checked after the last await, right before the synchronous start.
      const updating = old ? updateBlocking(old.tool, old.command) : null;
      if (updating) return reply.code(409).send({ error: 'tool-updating', tool: updating });
      const newId = deps.sm.acceptRestore(req.body.id, dim);
      if (!newId) return reply.code(409).send({ error: 'session is not orphaned' });
      return { newId };
    },
  );

  f.post<{ Body: { id: string } }>(
    '/api/sessions/discard-restore',
    async (req, reply) => {
      const ok = deps.sm.discardRestore(req.body.id);
      if (!ok) return reply.code(409).send({ error: 'session is not orphaned' });
      return { ok: true };
    },
  );
}
