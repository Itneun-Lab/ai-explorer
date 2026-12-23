import type { FastifyInstance } from 'fastify';
import { realDeps as availability } from '../../util/toolAvailability.js';
import {
  applyStatusLine, revertStatusLine, STATUS_LINE_TOOLS, statusLineInfo, type StatusLineTool,
} from '../../util/statusLinePreset.js';

/** Settings › CLI 설정 › 상태줄 프리셋: show whether this PC's claude /
 *  codex / agy use the preset, write it, or put the original back. */
export function registerStatusLineRoutes(f: FastifyInstance): void {
  const toolBody = {
    schema: {
      body: {
        type: 'object',
        required: ['tool'],
        properties: { tool: { type: 'string', enum: [...STATUS_LINE_TOOLS] } },
      },
    },
  };

  f.get('/api/statusline', async () => ({ info: statusLineInfo() }));

  f.post<{ Body: { tool: StatusLineTool } }>('/api/statusline/apply', toolBody, async (req, reply) => {
    try {
      const hasPwsh = req.body.tool !== 'codex' && process.platform === 'win32'
        ? await availability.exists('pwsh')
        : true;
      applyStatusLine(req.body.tool, { hasPwsh });
      return { ok: true, info: statusLineInfo() };
    } catch (err) {
      return reply.code(500).send({ error: `상태줄 적용 실패: ${(err as Error).message}` });
    }
  });

  f.post<{ Body: { tool: StatusLineTool } }>('/api/statusline/revert', toolBody, async (req, reply) => {
    try {
      revertStatusLine(req.body.tool);
      return { ok: true, info: statusLineInfo() };
    } catch (err) {
      return reply.code(500).send({ error: `상태줄 되돌리기 실패: ${(err as Error).message}` });
    }
  });
}
