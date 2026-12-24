import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionManager } from '../../session/SessionManager.js';
import { _resetForTests, detectVersions, type ToolVersionInfo, type ToolVersionsDeps } from '../../util/toolVersions.js';
import type { GuardedResult } from '../../util/npmUpdateGuard.js';
import { registerToolsRoutes, type ToolsRoutesDeps } from './tools.js';
import { registerSessionRoutes } from './sessions.js';
import { registerRestoreRoutes } from './restore.js';
import type { RestorePlanner } from '../../lifecycle/RestorePlanner.js';
import type { ToolAvailability } from '../../util/toolAvailability.js';
import { UsageService, _useUsageServiceForTests } from '../../usage/usageService.js';
import type { UsageReport } from '../../usage/types.js';
import { toolBeingUpdated } from '../../util/toolUpdateLock.js';
import { ModelService, _useModelServiceForTests } from '../../models/modelService.js';

beforeEach(() => { _resetForTests(); });

/** Polls until `ok()`, at most 5 s: a fixed short wait fails on a loaded run. */
async function until(ok: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const sm = { list: () => [] } as unknown as SessionManager;
const codex = (managed: 'npm' | 'other' = 'npm'): ToolVersionInfo[] =>
  [{ tool: 'codex', current: '0.40.0', latest: '0.41.0', updateAvailable: true, managed, path: 'C:\\npm\\codex.cmd' }];

function app(update: NonNullable<ToolsRoutesDeps['update']>) {
  const f = Fastify();
  registerToolsRoutes(f, { sm, update });
  return (tool = 'codex') => f.inject({ method: 'POST', url: '/api/tools/update', payload: { tool } });
}

describe('GET /api/tools/claude-new-conversation (같은 폴더에 claude 탭 하나 더)', () => {
  it('answers what the session manager says, with the reason', async () => {
    for (const answer of [
      { available: true, reason: null },
      { available: false, reason: 'version' },
      { available: false, reason: 'own-flags' },
    ] as const) {
      const f = Fastify();
      registerToolsRoutes(f, { sm: { list: () => [], claudeNewConversation: () => answer } as unknown as SessionManager });
      const res = await f.inject({ method: 'GET', url: '/api/tools/claude-new-conversation' });
      expect([res.statusCode, res.json()]).toEqual([200, answer]);
    }
  });
});

describe('POST /api/tools/update', () => {
  it('an AI-only install never installs OpenCode (its version row reads as not installed)', async () => {
    let installs = 0;
    const f = Fastify();
    registerToolsRoutes(f, {
      sm,
      retiredTools: () => ['shell', 'cursor', 'opencode'],
      update: { blocked: () => false, detect: async () => [], install: async () => { installs++; return { ok: true }; } },
    });
    const res = await f.inject({ method: 'POST', url: '/api/tools/update', payload: { tool: 'opencode' } });
    expect([res.statusCode, res.json()]).toEqual([409, { error: 'tool-retired', tool: 'opencode' }]);
    expect(installs).toBe(0);
    expect(toolBeingUpdated()).toBeNull();
  });

  it('refuses outright under vitest / AIE_NO_CLI_AUTOUPDATE (the default switch)', async () => {
    let installs = 0;
    const post = app({ detect: async () => codex(), install: async () => { installs++; return { ok: true }; } });
    const res = await post();
    expect([res.statusCode, res.json()]).toEqual([403, { error: 'updates-disabled' }]);
    expect(installs).toBe(0);
  });

  it('a second request while the first is still probing versions is refused (one install at a time)', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    let installs = 0;
    const post = app({
      blocked: () => false,
      detect: async () => { await gate; return codex(); },
      install: async () => { installs++; return { ok: true }; },
    });
    const first = post();
    await until(() => toolBeingUpdated() !== null);
    const second = await post();
    expect([second.statusCode, second.json().error]).toEqual([429, 'update-in-progress']);
    release();
    expect((await first).statusCode).toBe(200);
    expect(installs).toBe(1);
    // ...and the lock is released afterwards, also after a refusal.
    const third = await post();
    expect(third.statusCode).toBe(200);
  });

  it('frees the lock when it refuses (not npm\u2019s copy)', async () => {
    const post = app({ blocked: () => false, detect: async () => codex('other'), install: async () => ({ ok: true }) });
    expect((await post()).json().error).toBe('not-npm-install');
    expect((await post()).json().error).toBe('not-npm-install');
  });

  it('maps an unverifiable running check to cannot-verify (409), not a failed install', async () => {
    const unverified: GuardedResult = { ok: false, reason: 'unverified', detail: 'WMI' };
    const post = app({ blocked: () => false, detect: async () => codex(), install: async () => unverified });
    const res = await post();
    expect([res.statusCode, res.json().error]).toEqual([409, 'cannot-verify']);
  });

  it('maps an unreadable npm root to npm-root-unknown (409)', async () => {
    const noRoot: GuardedResult = { ok: false, reason: 'no-npm-root', detail: 'npm root -g: exit 1' };
    const post = app({ blocked: () => false, detect: async () => codex(), install: async () => noRoot });
    const res = await post();
    expect([res.statusCode, res.json().error]).toEqual([409, 'npm-root-unknown']);
  });

  describe('the kept model list of the updated CLI', () => {
    /** A model service whose codex list is read from a stand-in (no CLI starts), reads counted. */
    function keptCodexList() {
      const reads = { n: 0 };
      const service = new ModelService({
        now: Date.now,
        installed: async () => true,
        run: async () => ({ code: 0, stdout: '', timedOut: false }),
        codexList: async () => { reads.n++; return { models: [{ id: `gpt-${reads.n}`, label: 'x' }], effortsByModel: {} }; },
        blocked: () => false,
      });
      _useModelServiceForTests(service);
      return { service, reads };
    }

    it('is dropped when the update succeeds, so the next list is read again', async () => {
      const { service, reads } = keptCodexList();
      try {
        expect((await service.get('codex')).models[0]?.id).toBe('gpt-1');
        expect((await service.get('codex')).models[0]?.id).toBe('gpt-1');
        expect(reads.n).toBe(1);
        const post = app({ blocked: () => false, detect: async () => codex(), install: async () => ({ ok: true }) });
        expect((await post()).statusCode).toBe(200);
        expect((await service.get('codex')).models[0]?.id).toBe('gpt-2');
      } finally { _useModelServiceForTests(null); }
    });

    it('is kept when the update does not happen (refused, failed)', async () => {
      const { service, reads } = keptCodexList();
      try {
        await service.get('codex');
        const refused = app({ blocked: () => false, detect: async () => codex(), install: async () => ({ ok: false, reason: 'in-use', detail: 'x' }) });
        expect((await refused()).statusCode).toBe(409);
        const failed = app({ blocked: () => false, detect: async () => codex(), install: async () => ({ ok: false, reason: 'failed', detail: 'x' } as GuardedResult) });
        expect((await failed()).statusCode).toBe(500);
        const notNpm = app({ blocked: () => false, detect: async () => codex('other'), install: async () => ({ ok: true }) });
        expect((await notNpm()).statusCode).toBe(409);
        await service.get('codex');
        expect(reads.n).toBe(1);
      } finally { _useModelServiceForTests(null); }
    });
  });
});

describe('tabs of a CLI being updated', () => {
  it('do not start (new, restart, restore) until the install is done; other CLIs do', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const started: string[] = [];
    const fakeSm = {
      list: () => [],
      get: (id: string) => ({ id, tool: id.startsWith('codex') ? 'codex' : 'claude', command: null }),
      create: (req: { tool: string }) => { started.push(`create:${req.tool}`); return 'new'; },
      restart: (id: string) => { started.push(`restart:${id}`); return 'r'; },
      acceptRestore: (id: string) => { started.push(`restore:${id}`); return 'a'; },
    } as unknown as SessionManager;
    const f = Fastify();
    registerToolsRoutes(f, {
      sm: fakeSm,
      update: { blocked: () => false, detect: async () => codex(), install: async () => { await gate; return { ok: true }; } },
    });
    const available = { claude: true, codex: true, agy: true, opencode: true } as unknown as ToolAvailability;
    registerSessionRoutes(f, { sm: fakeSm, detectAvailability: async () => available });
    registerRestoreRoutes(f, { sm: fakeSm, planner: { compute: () => [] } as unknown as RestorePlanner });

    const update = f.inject({ method: 'POST', url: '/api/tools/update', payload: { tool: 'codex' } });
    await until(() => toolBeingUpdated() !== null);
    const dims = { cols: 80, rows: 24 };
    const refused = [
      await f.inject({ method: 'POST', url: '/api/sessions', payload: { tool: 'codex', cwd: 'C:\\p', ...dims } }),
      await f.inject({ method: 'POST', url: '/api/sessions/codex-1/restart', payload: dims }),
      await f.inject({ method: 'POST', url: '/api/sessions/accept-restore', payload: { id: 'codex-2', ...dims } }),
    ];
    expect(refused.map((r) => [r.statusCode, r.json().error])).toEqual(Array(3).fill([409, 'tool-updating']));
    const other = await f.inject({ method: 'POST', url: '/api/sessions', payload: { tool: 'claude', cwd: 'C:\\p', ...dims } });
    expect(other.statusCode).toBe(200);
    expect(started).toEqual(['create:claude']);

    release();
    expect((await update).statusCode).toBe(200);
    const after = await f.inject({ method: 'POST', url: '/api/sessions', payload: { tool: 'codex', cwd: 'C:\\p', ...dims } });
    expect(after.statusCode).toBe(200);
    expect(started).toEqual(['create:claude', 'create:codex']);
  });
});

describe('while a CLI is being installed', () => {
  /** An update of codex held open until `finish()`; installs counted. */
  function holding(extra: Partial<NonNullable<ToolsRoutesDeps['update']>> = {}) {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const calls = { detect: 0, install: 0 };
    const fakeSm = {
      list: () => [],
      get: (id: string) => ({ id, tool: 'shell', command: id === 'path' ? '"C:\\npm dir\\codex.cmd"' : 'codex' }),
      create: () => 'new',
      restart: () => 'r',
      acceptRestore: () => 'a',
    } as unknown as SessionManager;
    const f = Fastify();
    registerToolsRoutes(f, {
      sm: fakeSm,
      update: {
        blocked: () => false,
        detect: async () => { calls.detect++; return codex(); },
        install: async () => { calls.install++; await gate; return { ok: true }; },
        ...extra,
      },
    });
    // Not installed yet (a first install): still "being updated", not "not installed".
    const none = { claude: true, codex: false, agy: true, opencode: true } as unknown as ToolAvailability;
    registerSessionRoutes(f, { sm: fakeSm, detectAvailability: async () => none });
    registerRestoreRoutes(f, { sm: fakeSm, planner: { compute: () => [] } as unknown as RestorePlanner });
    const update = f.inject({ method: 'POST', url: '/api/tools/update', payload: { tool: 'codex' } });
    return { f, calls, update, finish: () => release() };
  }
  const dims = { cols: 80, rows: 24 };

  it('a tab that runs the CLI does not start, whatever its tool, and a first install says so', async () => {
    const h = holding();
    await until(() => h.calls.detect === 1);
    const res = [
      await h.f.inject({ method: 'POST', url: '/api/sessions', payload: { tool: 'codex', cwd: 'C:\\p', ...dims } }),
      await h.f.inject({ method: 'POST', url: '/api/sessions', payload: { tool: 'shell', command: 'codex', cwd: 'C:\\p', ...dims } }),
      await h.f.inject({ method: 'POST', url: '/api/sessions/path/restart', payload: dims }),
      await h.f.inject({ method: 'POST', url: '/api/sessions/accept-restore', payload: { id: 'cmd', ...dims } }),
    ];
    expect(res.map((r) => [r.statusCode, r.json().error, r.json().tool])).toEqual(Array(4).fill([409, 'tool-updating', 'codex']));
    const shell = await h.f.inject({ method: 'POST', url: '/api/sessions', payload: { tool: 'shell', cwd: 'C:\\p', ...dims } });
    expect(shell.statusCode).toBe(200);
    h.finish();
    expect((await h.update).statusCode).toBe(200);
  });

  it('the version list is answered without starting any CLI, even when asked to refresh', async () => {
    // A last result from before the update.
    await detectVersions({
      execVersion: async () => '0.40.0', fetchLatestVersion: async () => '0.41.0',
      resolveExecutable: async (t) => `C:\\npm\\${t}.cmd`, isNpmShim: () => true, now: () => 1,
    });
    const h = holding();
    await until(() => h.calls.install === 1);
    expect(h.calls).toEqual({ detect: 1, install: 1 });
    const res = await h.f.inject({ method: 'GET', url: '/api/tools/versions?refresh=true' });
    expect(res.statusCode).toBe(200);
    expect(res.json().versions.find((v: ToolVersionInfo) => v.tool === 'codex').current).toBe('0.40.0');
    expect(h.calls.detect).toBe(1);
    h.finish();
    expect((await h.update).statusCode).toBe(200);
  });

  it('waits for a version probe that was already running before installing', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const slow: ToolVersionsDeps = {
      execVersion: vi.fn().mockImplementation(async () => { await gate; return '0.40.0'; }),
      fetchLatestVersion: async () => null, resolveExecutable: async () => null, isNpmShim: () => true, now: () => 1,
    };
    void detectVersions(slow);
    const h = holding();
    await until(() => h.calls.detect === 1);
    await sleep(100);
    expect(h.calls).toEqual({ detect: 1, install: 0 });
    release();
    await until(() => h.calls.install === 1);
    expect(h.calls.install).toBe(1);
    h.finish();
    expect((await h.update).statusCode).toBe(200);
  });

  it('waits for a usage reading of the CLI that was already running before installing', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    // A stand-in reading (no CLI starts): running for codex until released.
    const stub = async (): Promise<UsageReport> => { await gate; return { tool: 'codex' } as UsageReport; };
    const service = new UsageService({ fetchers: { claude: stub, codex: stub, agy: stub }, now: Date.now, blocked: () => false });
    _useUsageServiceForTests(service);
    try {
      const probe = service.get('codex');
      const h = holding();
      await until(() => h.calls.detect === 1);
      await sleep(100);
      expect(h.calls).toEqual({ detect: 1, install: 0 });
      release();
      await probe;
      await until(() => h.calls.install === 1);
      expect(h.calls.install).toBe(1);
      h.finish();
      expect((await h.update).statusCode).toBe(200);
    } finally {
      _useUsageServiceForTests(null);
    }
  });

  it('waits for a model list read of the CLI that was already running before installing', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    // A stand-in read (no CLI starts): running for codex until released.
    const service = new ModelService({
      now: Date.now,
      installed: async () => true,
      run: async () => ({ code: 0, stdout: '', timedOut: false }),
      codexList: async () => { await gate; return { models: [], effortsByModel: {} }; },
      blocked: () => false,
    });
    _useModelServiceForTests(service);
    try {
      const read = service.get('codex');
      const h = holding();
      await until(() => h.calls.detect === 1);
      await sleep(100);
      expect(h.calls).toEqual({ detect: 1, install: 0 });
      release();
      await read;
      await until(() => h.calls.install === 1);
      expect(h.calls.install).toBe(1);
      h.finish();
      expect((await h.update).statusCode).toBe(200);
    } finally {
      _useModelServiceForTests(null);
    }
  });
});
