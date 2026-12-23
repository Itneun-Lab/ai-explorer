import type { FsEntry, FsListResponse } from '../../../shared/api.js';
import type { FastifyInstance } from 'fastify';
import { readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, parse, sep } from 'node:path';
import { homedir } from 'node:os';
export type { FsEntry, FsListResponse } from '../../../shared/api.js';

/** Scan A: through Z: on Windows and return the drive roots that exist. */
function listWindowsDrives(): string[] {
  if (process.platform !== 'win32') return [];
  const drives: string[] = [];
  for (let i = 0; i < 26; i++) {
    const letter = String.fromCharCode(65 + i);
    const root = `${letter}:${sep}`;
    try {
      statSync(root);
      drives.push(root);
    } catch { /* drive not mounted */ }
  }
  return drives;
}

export function registerFsRoutes(f: FastifyInstance): void {
  f.get<{ Querystring: { path?: string } }>(
    '/api/fs/list',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: { path: { type: 'string' } },
        },
      },
    },
    async (req, reply): Promise<FsListResponse | { error: string }> => {
      const home = homedir();
      const drives = listWindowsDrives();

      const raw = req.query.path?.trim() ?? '';
      // No path → return roots (drives on Windows, '/' on POSIX).
      if (!raw) {
        return {
          path: '',
          parent: null,
          entries: drives.map((d) => ({ name: d, path: d })),
          ...(drives.length > 0 ? { drives } : {}),
          home,
        };
      }

      if (!isAbsolute(raw)) {
        return reply.code(400).send({ error: 'path must be absolute' });
      }

      const target = normalize(raw);

      let stat;
      try { stat = statSync(target); }
      catch (err) {
        return reply.code(404).send({ error: `cannot stat: ${(err as Error).message}` });
      }
      if (!stat.isDirectory()) {
        return reply.code(400).send({ error: 'not a directory' });
      }

      let entries: FsEntry[];
      try {
        const dirents = readdirSync(target, { withFileTypes: true });
        entries = dirents
          .filter((d) => {
            if (!d.isDirectory()) return false;
            // Hide pure-junction reparse points like "Application Data" that throw on read.
            // Keep dot-prefixed dirs (.git, .vscode) — user may want to navigate them.
            return true;
          })
          .map((d) => ({ name: d.name, path: join(target, d.name) }))
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
      } catch (err) {
        return reply.code(403).send({ error: `cannot read directory: ${(err as Error).message}` });
      }

      // Parent: dirname() of a drive root returns itself (e.g. dirname('C:\\') === 'C:\\').
      // Treat that as "no parent" so the UI can show drive picker instead.
      const parsed = parse(target);
      const isRoot = target === parsed.root;
      const parent = isRoot ? null : dirname(target);

      return {
        path: target,
        parent,
        entries,
        ...(drives.length > 0 ? { drives } : {}),
        home,
      };
    },
  );
}
