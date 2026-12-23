import type { FastifyInstance } from 'fastify';
import { isLoopback } from '../auth.js';
import { readClipboardFilePaths } from '../../util/clipboardPaths.js';

/**
 * When the user copies files in Explorer and pastes into a terminal, the page
 * never sees their absolute paths. The daemon can read the OS clipboard's
 * file-drop list directly and hand the paths back.
 */
export function registerClipboardRoutes(f: FastifyInstance): void {
  f.get('/api/clipboard/file-paths', async (req, reply) => {
    if (!isLoopback(req.ip)) {
      return reply.code(403).send({ error: 'loopback-only' });
    }
    return { paths: await readClipboardFilePaths() };
  });
}
