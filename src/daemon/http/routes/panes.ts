import type { FastifyInstance } from 'fastify';
import type { MetadataStore } from '../../store/MetadataStore.js';
import type { Tool } from '../../types/session.js';

export function registerPanesRoutes(
  f: FastifyInstance,
  deps: { store: MetadataStore },
): void {
  f.get('/api/panes', async () => ({ panes: deps.store.listPanes() }));

  f.put<{ Params: { paneId: string }; Body: { tool: Tool | null; activeSessionId: string | null } }>(
    '/api/panes/:paneId',
    {
      schema: {
        params: {
          type: 'object',
          required: ['paneId'],
          properties: {
            paneId: { type: 'string', pattern: '^pane-[a-z-]+$' },
          },
        },
        body: {
          type: 'object',
          required: ['tool', 'activeSessionId'],
          properties: {
            tool: {
              // The daemon's first-class Tool type covers the four it can
              // spawn (claude/codex/opencode/shell); migrated tabs and
              // restore offers can carry tools the Electron build owned
              // (agy/cursor). The DB column is plain text and just
              // remembers the last-used tool per pane, so accept the full
              // client-side set rather than 400ing on legitimate state.
              //
              // `gemini` is intentionally absent — the consumer CLI is being
              // discontinued. Old rows with tool='gemini' can still exist in
              // session.db (read-only display); UI no longer offers it.
              anyOf: [
                { type: 'string', enum: ['claude', 'codex', 'agy', 'opencode', 'cursor', 'shell'] },
                { type: 'null' },
              ],
            },
            activeSessionId: {
              anyOf: [
                { type: 'string' },
                { type: 'null' },
              ],
            },
          },
        },
      },
    },
    async (req) => {
      deps.store.upsertPane({
        paneId: req.params.paneId,
        tool: req.body.tool,
        activeSessionId: req.body.activeSessionId,
      });
      return { ok: true };
    },
  );
}
