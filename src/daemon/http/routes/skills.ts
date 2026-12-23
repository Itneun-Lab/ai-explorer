import type { FastifyInstance, FastifyReply } from 'fastify';
import { existsSync, statSync } from 'node:fs';
import { defaultRulesPaths, type RulesPaths } from '../../util/agentRules.js';
import { openFolder } from '../../util/openFolder.js';
import type { SkillsSnapshot as SkillsSnapshotDto } from '../../../shared/api.js';
import {
  applyGroup, cleanupOpencode, groupDirOf, listSkills, loadBundle, removeGroup, SKILL_TOOLS,
  type SkillOpResult, type SkillsContext, type SkillTool,
} from '../../util/skills.js';
import { detect, invalidate } from '../../util/toolAvailability.js';

export interface SkillsRoutesDeps {
  /** resources/skills with catalog.json; null when the app has none. */
  bundleDir: string | null;
  /** backups/skills under the app's config folder. */
  backupDir: string;
  /** CLI config folders. Tests inject temp folders; production derives them
   *  per request (CLAUDE_CONFIG_DIR etc. as the daemon sees them). */
  paths?: () => RulesPaths;
  /** Which CLIs are installed; `refresh` drops the cached answer. */
  availability?: (refresh: boolean) => Promise<Record<SkillTool, boolean>>;
}

const LABEL: Record<SkillTool, string> = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
const NO_BUNDLE = '앱에 포함된 스킬을 찾지 못했습니다';

/** Settings › 스킬: the bundled skill group with its state for each CLI, and
 *  apply / remove / clean up. Requests name a CLI only — see util/skills.ts. */
export function registerSkillsRoutes(f: FastifyInstance, deps: SkillsRoutesDeps): void {
  const availability = deps.availability ?? (async (refresh: boolean) => {
    if (refresh) invalidate();
    const all = await detect();
    return { claude: all.claude, codex: all.codex, agy: all.agy };
  });
  const ctxOf = (): SkillsContext | null => deps.bundleDir
    ? { bundleDir: deps.bundleDir, paths: (deps.paths ?? defaultRulesPaths)(), backupDir: deps.backupDir }
    : null;

  async function snapshot(refresh = false): Promise<SkillsSnapshotDto> {
    const ctx = ctxOf();
    if (!ctx) return { backupDir: deps.backupDir, error: NO_BUNDLE };
    return { ...listSkills(ctx, await availability(refresh)), backupDir: deps.backupDir };
  }

  f.get<{ Querystring: { refresh?: string } }>('/api/skills', {
    schema: { querystring: { type: 'object', properties: { refresh: { type: 'string' } } } },
  }, async (req, reply) => {
    try {
      return await snapshot(req.query.refresh === '1' || req.query.refresh === 'true');
    } catch (err) {
      return reply.code(500).send({ error: `스킬 목록을 읽지 못했습니다: ${(err as Error).message}` });
    }
  });

  const toolSchema = { type: 'string', enum: [...SKILL_TOOLS] };
  const hashSchema = { type: 'string', maxLength: 128 };
  const bodySchema = {
    type: 'object', additionalProperties: false, required: ['tool', 'stateHash'],
    properties: { tool: toolSchema, stateHash: hashSchema },
  };
  type Body = { tool: SkillTool; stateHash: string };

  async function answer(reply: FastifyReply, label: string, r: SkillOpResult): Promise<unknown> {
    if (r.ok) return { ok: true, changed: r.changed, backup: r.backup, warnings: r.warnings, ...(await snapshot()) };
    switch (r.error) {
      case 'changed':
        // The screen was out of date: send the current state with the refusal.
        return reply.code(409).send({ error: 'changed', ...(await snapshot()) });
      case 'cli-missing':
        return reply.code(400).send({ error: `${label}가 설치되어 있지 않아 적용하지 않았습니다` });
      case 'linked':
        return reply.code(400).send({ error: '링크(정션)로 연결된 폴더가 있어 앱이 바꾸지 않습니다. 직접 정리해 주세요' });
      case 'not-installed':
        return reply.code(400).send({ error: '앱이 설치한 스킬이 없어 지우지 않았습니다' });
      case 'incomplete':
        return reply.code(400).send({ error: '폴더를 끝까지 확인하지 못해(파일이 너무 많거나 읽지 못한 항목이 있음) 앱이 바꾸지 않습니다' });
      case 'unsafe-path':
        return reply.code(400).send({ error: '스킬 폴더 경로에 $ ` " 문자가 있어 스킬 명령이 깨질 수 있으므로 설치하지 않습니다' });
      case 'busy':
        return reply.code(423).send({ error: r.message ?? '스킬 폴더를 쓰는 프로그램이 있습니다' });
      case 'bundle':
        return reply.code(500).send({ error: `앱에 포함된 스킬에 문제가 있습니다: ${r.message ?? ''}` });
      default:
        return reply.code(500).send({ error: `실패: ${r.message ?? ''}` });
    }
  }

  f.post<{ Body: Body }>('/api/skills/apply', { schema: { body: bodySchema } }, async (req, reply) => {
    const ctx = ctxOf();
    if (!ctx) return reply.code(404).send({ error: NO_BUNDLE });
    const { tool, stateHash } = req.body;
    try {
      return await answer(reply, LABEL[tool], await applyGroup(ctx, await availability(false), tool, stateHash));
    } catch (err) {
      return reply.code(500).send({ error: `적용 실패: ${(err as Error).message}` });
    }
  });

  f.post<{ Body: Body }>('/api/skills/remove', { schema: { body: bodySchema } }, async (req, reply) => {
    const ctx = ctxOf();
    if (!ctx) return reply.code(404).send({ error: NO_BUNDLE });
    const { tool, stateHash } = req.body;
    try {
      return await answer(reply, LABEL[tool], await removeGroup(ctx, tool, stateHash));
    } catch (err) {
      return reply.code(500).send({ error: `해제 실패: ${(err as Error).message}` });
    }
  });

  // What 3.5.36 installed for OpenCode, which the app no longer supports.
  f.post<{ Body: { stateHash: string } }>('/api/skills/cleanup-opencode', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['stateHash'], properties: { stateHash: hashSchema } } },
  }, async (req, reply) => {
    const ctx = ctxOf();
    if (!ctx) return reply.code(404).send({ error: NO_BUNDLE });
    try {
      return await answer(reply, 'OpenCode', await cleanupOpencode(ctx, req.body.stateHash));
    } catch (err) {
      return reply.code(500).send({ error: `정리 실패: ${(err as Error).message}` });
    }
  });

  f.post('/api/skills/open-backups', async (_req, reply) => {
    if (!existsSync(deps.backupDir)) return reply.code(404).send({ error: '아직 백업이 없습니다' });
    const r = openFolder(deps.backupDir);
    return r.ok ? { ok: true } : reply.code(500).send({ error: `열기 실패: ${r.reason ?? ''}` });
  });

  // Show a CLI's group folder in Explorer.
  f.post<{ Body: { tool: SkillTool } }>('/api/skills/open', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['tool'], properties: { tool: toolSchema } } },
  }, async (req, reply) => {
    const ctx = ctxOf();
    if (!ctx) return reply.code(404).send({ error: NO_BUNDLE });
    let group: string;
    try { group = loadBundle(ctx.bundleDir).group.name; } catch (err) {
      return reply.code(500).send({ error: `앱에 포함된 스킬에 문제가 있습니다: ${(err as Error).message}` });
    }
    const dir = groupDirOf(req.body.tool, ctx.paths, group);
    // Only ever a folder: Explorer would run a file of the same name.
    let isDir = false;
    try { isDir = statSync(dir).isDirectory(); } catch { /* missing */ }
    if (!isDir) return reply.code(404).send({ error: '폴더가 없습니다' });
    const r = openFolder(dir);
    return r.ok ? { ok: true } : reply.code(500).send({ error: `열기 실패: ${r.reason ?? ''}` });
  });
}
