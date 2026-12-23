import type { FastifyInstance } from 'fastify';
import { normalize } from 'node:path';
import { openFolder } from '../../util/openFolder.js';
import { isProjectFolder, scanProjectFolders } from '../../util/projectFolders.js';

/** Settings › 프로젝트 폴더: list the app-created project folders per CLI and
 *  open one in the file manager. `dataPath` is read per request so a changed
 *  data folder applies without a restart. */
export function registerProjectFolderRoutes(
  f: FastifyInstance,
  deps: { config: { dataPath: string } },
): void {
  f.get('/api/project-folders', async () => {
    const root = deps.config.dataPath;
    return { root, groups: await scanProjectFolders(root) };
  });

  f.post<{ Body: { path: string } }>(
    '/api/project-folders/open',
    {
      schema: {
        body: {
          type: 'object',
          required: ['path'],
          properties: { path: { type: 'string', minLength: 1 } },
        },
      },
    },
    async (req, reply) => {
      if (!isProjectFolder(deps.config.dataPath, req.body.path)) {
        return reply.code(400).send({ error: '프로젝트 폴더가 아닙니다' });
      }
      const r = openFolder(normalize(req.body.path));
      if (!r.ok) return reply.code(409).send({ error: r.reason ?? 'cannot open' });
      return { ok: true };
    },
  );
}
