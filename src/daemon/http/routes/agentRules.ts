import type { FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  INSTRUCTION_TOOLS, listAllRulesFiles, readRulesDoc, rulesFilePath, saveRulesDoc, type InstructionTool,
} from '../../util/agentRules.js';
import { launch, openFolder } from '../../util/openFolder.js';
import { systemRoot } from '../../util/systemRoot.js';

export interface AgentRulesRoutesDeps {
  /** Where the previous content goes before each save. */
  backupDir: string;
}

/** Settings › 공통 지침: list, read, save and open each CLI's global
 *  instruction file. Files are addressed by (tool, id) only — see
 *  util/agentRules.ts. */
export function registerAgentRulesRoutes(f: FastifyInstance, deps: AgentRulesRoutesDeps): void {
  const toolSchema = { type: 'string', enum: [...INSTRUCTION_TOOLS] };
  const idSchema = { type: 'string', pattern: '^[a-z0-9-]{1,32}$' };

  f.get('/api/agent-rules', async () => ({ tools: listAllRulesFiles(), backupDir: deps.backupDir }));

  f.post('/api/agent-rules/open-backups', async (_req, reply) => {
    if (!existsSync(deps.backupDir)) return reply.code(404).send({ error: '아직 백업이 없습니다' });
    const r = openFolder(deps.backupDir);
    return r.ok ? { ok: true } : reply.code(500).send({ error: `열기 실패: ${r.reason ?? ''}` });
  });

  f.get<{ Querystring: { tool: InstructionTool; id: string } }>('/api/agent-rules/file', {
    schema: {
      querystring: {
        type: 'object', required: ['tool', 'id'],
        properties: { tool: toolSchema, id: idSchema },
      },
    },
  }, async (req, reply) => {
    const doc = readRulesDoc(req.query.tool, req.query.id);
    if (!doc) return reply.code(404).send({ error: '알 수 없는 지침 파일입니다' });
    return doc;
  });

  f.put<{ Body: { tool: InstructionTool; id: string; content: string; baseHash: string | null } }>('/api/agent-rules/file', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['tool', 'id', 'content', 'baseHash'],
        properties: {
          tool: toolSchema, id: idSchema,
          content: { type: 'string' },
          baseHash: { type: ['string', 'null'] },
        },
      },
    },
  }, async (req, reply) => {
    const { tool, id, content, baseHash } = req.body;
    try {
      const r = saveRulesDoc(tool, id, content, baseHash, { backupDir: deps.backupDir });
      if (r.ok) return { ok: true, doc: r.doc };
      switch (r.error) {
        case 'changed':
          return reply.code(409).send({ error: 'changed' });
        case 'unknown-file':
          return reply.code(404).send({ error: '알 수 없는 지침 파일입니다' });
        case 'too-large':
          return reply.code(413).send({ error: '파일이 너무 큽니다' });
        default:
          return reply.code(400).send({ error: r.error, reason: r.reason });
      }
    } catch (err) {
      return reply.code(500).send({ error: `저장 실패: ${(err as Error).message}` });
    }
  });

  // Open the file with its default app, or show it in Explorer.
  f.post<{ Body: { tool: InstructionTool; id: string; mode: 'file' | 'folder' } }>('/api/agent-rules/open', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['tool', 'id', 'mode'],
        properties: { tool: toolSchema, id: idSchema, mode: { type: 'string', enum: ['file', 'folder'] } },
      },
    },
  }, async (req, reply) => {
    const path = rulesFilePath(req.body.tool, req.body.id);
    if (!path) return reply.code(404).send({ error: '알 수 없는 지침 파일입니다' });
    const fileExists = existsSync(path);
    const dir = dirname(path);
    if (req.body.mode === 'file' && !fileExists) return reply.code(404).send({ error: '파일이 아직 없습니다' });
    if (req.body.mode === 'folder' && !fileExists && !existsSync(dir)) {
      return reply.code(404).send({ error: '폴더가 아직 없습니다' });
    }
    try {
      if (process.platform === 'win32') {
        const args = req.body.mode === 'file' ? [path] : fileExists ? ['/select,', path] : [dir];
        // Full path: a bare name is also looked up in the current folder first.
        launch(join(systemRoot(), 'explorer.exe'), args);
      } else {
        const target = req.body.mode === 'file' ? path : dir;
        launch(process.platform === 'darwin' ? 'open' : 'xdg-open', [target]);
      }
      return { ok: true };
    } catch (err) {
      return reply.code(500).send({ error: `열기 실패: ${(err as Error).message}` });
    }
  });
}
