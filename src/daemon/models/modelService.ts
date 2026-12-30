import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ModelEntry, ModelList } from '../../shared/api.js';
import {
  CLAUDE_MODEL_ALIASES, CLAUDE_MODEL_VERSIONS, claudeModelLabel, FIXED_EFFORTS, isModelTool, type ModelTool,
} from '../../shared/tabModel.js';
import { codexHomeDir } from '../session/conversations.js';
import { detect } from '../util/toolAvailability.js';
import { toolBeingUpdated } from '../util/toolUpdateLock.js';
import {
  LIST_COMMANDS, parseAgyModels, parseOpencodeModels, readCodexCache, runListCommand,
  type CodexList, type ListRunResult, type ListTool,
} from './modelLists.js';

/**
 * The model lists of the 모델 고르기 창 (GET /api/models/:tool). A list is kept
 * 10 minutes, one start per CLI at a time, and nothing is asked while the app
 * updates that CLI (the CLIs agy and opencode are started to read theirs).
 * An answer with an `error` is never kept, so a CLI installed or updated
 * meanwhile is asked again on the next open.
 */

export const MODEL_CACHE_MS = 10 * 60_000;

/** codex's levels when a model has no entry of its own (codex.efforts). */
const CODEX_DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

export const MODEL_LIST_ERRORS = {
  updating: 'CLI를 업데이트하는 중입니다. 끝나면 다시 불러오세요.',
  timeout: '목록을 불러오는 시간이 초과되었습니다',
  failed: '목록을 불러오지 못했습니다',
  codexCache: 'codex 모델 목록 파일을 읽을 수 없습니다',
  notInstalled: (tool: string): string => `${tool}가 설치되지 않았습니다`,
} as const;

/** The CLIs whose list is read (claude's is fixed text). */
type ReadTool = Exclude<ModelTool, 'claude'>;

export interface ModelServiceDeps {
  now: () => number;
  /** Whether the CLI is on PATH (toolAvailability). */
  installed: (tool: ListTool) => Promise<boolean>;
  /** Starts `agy models` / `opencode models`. */
  run: (tool: ListTool) => Promise<ListRunResult>;
  /** codex's own list, or null when its file is missing or broken. */
  codexList: () => Promise<CodexList | null>;
  /** The CLI the app is updating: its list isn't read by starting it. */
  blocked: (tool: ListTool) => boolean;
}

const list = (tool: ModelTool, models: ModelEntry[], efforts: readonly string[], rest: Partial<ModelList> = {}): ModelList =>
  ({ tool, models, efforts: [...efforts], ...rest });

export class ModelService {
  private readonly cache = new Map<ReadTool, { at: number; list: ModelList }>();
  private readonly inflight = new Map<ReadTool, Promise<ModelList>>();
  /** Bumped by invalidate: a read that began before it is not kept. */
  private readonly epoch = new Map<ReadTool, number>();

  constructor(private readonly deps: ModelServiceDeps) {}

  get(tool: ModelTool, opts: { refresh?: boolean } = {}): Promise<ModelList> {
    // claude has no list to read: its aliases and versions are always there.
    if (tool === 'claude') {
      const models = [...CLAUDE_MODEL_ALIASES, ...CLAUDE_MODEL_VERSIONS].map((id) => ({ id, label: claudeModelLabel(id) }));
      return Promise.resolve(list('claude', models, FIXED_EFFORTS.claude));
    }
    // From here to inflight.set nothing awaits: an update that begins later
    // finds this run in `inflight` (modelsSettled) and waits for it.
    const running = this.inflight.get(tool);
    if (running) return running;
    const hit = this.cache.get(tool);
    if (hit && !opts.refresh && this.deps.now() - hit.at < MODEL_CACHE_MS) return Promise.resolve(hit.list);
    if (tool !== 'codex' && this.deps.blocked(tool)) {
      return Promise.resolve(this.empty(tool, MODEL_LIST_ERRORS.updating));
    }
    const began = this.epoch.get(tool) ?? 0;
    const job: Promise<ModelList> = this.read(tool)
      .catch(() => this.empty(tool, MODEL_LIST_ERRORS.failed))
      .then((result) => {
        if (!result.error && (this.epoch.get(tool) ?? 0) === began) this.cache.set(tool, { at: this.deps.now(), list: result });
        return result;
      })
      .finally(() => { if (this.inflight.get(tool) === job) this.inflight.delete(tool); });
    this.inflight.set(tool, job);
    return job;
  }

  /** Forgets the kept list of `tool`: its CLI was updated, so the models it
   *  offers may differ. The next ask reads again. */
  invalidate(tool: ModelTool): void {
    if (tool === 'claude') return;
    this.cache.delete(tool);
    this.epoch.set(tool, (this.epoch.get(tool) ?? 0) + 1);
  }

  /** Resolves once no read of `tool` is running (the CLI it started is gone). */
  async settled(tool: ModelTool): Promise<void> {
    if (tool === 'claude') return;
    await this.inflight.get(tool)?.catch(() => { /* ended either way */ });
  }

  private empty(tool: ReadTool, error: string): ModelList {
    return list(tool, [], tool === 'agy' ? FIXED_EFFORTS.agy : tool === 'codex' ? CODEX_DEFAULT_EFFORTS : [], { error });
  }

  private async read(tool: ReadTool): Promise<ModelList> {
    if (tool === 'codex') {
      const c = await this.deps.codexList();
      return c
        ? list('codex', c.models, CODEX_DEFAULT_EFFORTS, { effortsByModel: c.effortsByModel })
        : this.empty('codex', MODEL_LIST_ERRORS.codexCache);
    }
    if (!(await this.deps.installed(tool).catch(() => true))) return this.empty(tool, MODEL_LIST_ERRORS.notInstalled(tool));
    // The lock may have been taken while we asked: start nothing then.
    if (this.deps.blocked(tool)) return this.empty(tool, MODEL_LIST_ERRORS.updating);
    const r = await this.deps.run(tool);
    if (r.timedOut) return this.empty(tool, MODEL_LIST_ERRORS.timeout);
    const models = tool === 'agy' ? parseAgyModels(r.stdout) : parseOpencodeModels(r.stdout);
    // Models listed win over an odd exit code; none listed is a failure either way.
    if (models.length === 0) return this.empty(tool, MODEL_LIST_ERRORS.failed);
    return list(tool, models, tool === 'agy' ? FIXED_EFFORTS.agy : []);
  }
}

function realDeps(): ModelServiceDeps {
  return {
    now: Date.now,
    installed: async (tool) => (await detect())[tool],
    // Tests build servers around the real service: never start a real CLI there.
    run: (tool) => process.env['VITEST']
      ? Promise.resolve({ code: null, stdout: '', timedOut: false })
      : runListCommand(LIST_COMMANDS[tool]),
    codexList: () => readCodexCache(join(codexHomeDir(process.env, homedir()), 'models_cache.json')),
    blocked: (tool) => toolBeingUpdated() === tool,
  };
}

export const modelService = new ModelService(realDeps());
let current: ModelService = modelService;

/** Before the app updates `tool`: let a read that started it end first. */
export function modelsSettled(tool: string): Promise<void> {
  return isModelTool(tool) ? current.settled(tool) : Promise.resolve();
}

/** After the app updated `tool`: its kept model list is dropped. */
export function invalidateModels(tool: string): void {
  if (isModelTool(tool)) current.invalidate(tool);
}

/** Tests: the service modelsSettled waits on (null: the real one). */
export function _useModelServiceForTests(s: ModelService | null): void {
  current = s ?? modelService;
}
