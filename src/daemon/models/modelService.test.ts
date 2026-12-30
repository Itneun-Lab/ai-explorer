import { afterEach, describe, expect, it } from 'vitest';
import { CLAUDE_MODEL_ALIASES, CLAUDE_MODEL_VERSIONS, claudeModelLabel, FIXED_EFFORTS } from '../../shared/tabModel.js';
import { beginToolUpdate, endToolUpdate } from '../util/toolUpdateLock.js';
import type { CodexList, ListRunResult, ListTool } from './modelLists.js';
import {
  _useModelServiceForTests, invalidateModels, MODEL_CACHE_MS, MODEL_LIST_ERRORS, ModelService, modelService, modelsSettled,
} from './modelService.js';

const AGY_OUT = 'Fetching available models...\ngemini-3-pro-high\tGemini 3 Pro (High)\nclaude-sonnet-4-6\tClaude Sonnet\n';
const ok = (stdout: string): ListRunResult => ({ code: 0, stdout, timedOut: false });

interface Opts {
  installed?: (t: ListTool) => Promise<boolean>;
  run?: (t: ListTool, n: number) => Promise<ListRunResult>;
  codex?: () => Promise<CodexList | null>;
  blocked?: (t: string) => boolean;
}

function setup(o: Opts = {}) {
  let now = 1_000_000;
  const runs: ListTool[] = [];
  const codexReads: number[] = [];
  const service = new ModelService({
    now: () => now,
    installed: o.installed ?? (async () => true),
    run: (t) => { runs.push(t); return (o.run ?? (async (tool) => ok(tool === 'agy' ? AGY_OUT : 'a/b\nc/d\n')))(t, runs.length); },
    codexList: () => { codexReads.push(now); return (o.codex ?? (async () => ({ models: [{ id: 'gpt-x', label: 'GPT X' }], effortsByModel: { 'gpt-x': ['low'] } })))(); },
    blocked: (t) => (o.blocked ?? (() => false))(t),
  });
  return { service, runs, codexReads, advance: (ms: number) => { now += ms; } };
}

afterEach(() => { _useModelServiceForTests(null); });

describe('ModelService', () => {
  it('claude: the fixed aliases, versions and efforts, with nothing started or read', async () => {
    const s = setup({ installed: async () => { throw new Error('not asked'); }, blocked: () => true });
    const r = await s.service.get('claude');
    expect(r).toEqual({
      tool: 'claude',
      models: [...CLAUDE_MODEL_ALIASES, ...CLAUDE_MODEL_VERSIONS].map((id) => ({ id, label: claudeModelLabel(id) })),
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    });
    expect(s.runs).toEqual([]);
    expect(s.codexReads).toEqual([]);
    // A copy: nobody can change the shared lists through an answer.
    r.efforts.push('x');
    expect((await s.service.get('claude')).efforts).toEqual(FIXED_EFFORTS.claude);
  });

  it('agy: the parsed models and its effort levels', async () => {
    const s = setup();
    expect(await s.service.get('agy')).toEqual({
      tool: 'agy',
      models: [{ id: 'gemini-3-pro-high', label: 'Gemini 3 Pro (High)' }, { id: 'claude-sonnet-4-6', label: 'Claude Sonnet' }],
      efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    });
    expect(s.runs).toEqual(['agy']);
  });

  it('opencode: the listed models and no effort row', async () => {
    const s = setup();
    expect(await s.service.get('opencode')).toEqual({
      tool: 'opencode', models: [{ id: 'a/b', label: 'a/b' }, { id: 'c/d', label: 'c/d' }], efforts: [],
    });
  });

  it('codex: the cache file\'s models with each one\'s levels, and the usual levels for the rest', async () => {
    const s = setup();
    expect(await s.service.get('codex')).toEqual({
      tool: 'codex',
      models: [{ id: 'gpt-x', label: 'GPT X' }],
      efforts: ['low', 'medium', 'high', 'xhigh'],
      effortsByModel: { 'gpt-x': ['low'] },
    });
    expect(s.runs).toEqual([]);
  });

  it('codex: a missing or broken file is an empty list with the reason, and is read again next time', async () => {
    let missing = true;
    const s = setup({ codex: async () => (missing ? null : { models: [{ id: 'm', label: 'm' }], effortsByModel: {} }) });
    const a = await s.service.get('codex');
    expect(a).toMatchObject({ tool: 'codex', models: [], error: 'codex 모델 목록 파일을 읽을 수 없습니다' });
    expect(a.efforts).toEqual(['low', 'medium', 'high', 'xhigh']);
    missing = false;
    expect((await s.service.get('codex')).models).toHaveLength(1);
  });

  it('keeps a list 10 minutes; refresh and the 10 minutes ask again', async () => {
    const s = setup();
    await s.service.get('agy');
    s.advance(MODEL_CACHE_MS - 1);
    await s.service.get('agy');
    expect(s.runs).toHaveLength(1);
    s.advance(1);
    await s.service.get('agy');
    expect(s.runs).toHaveLength(2);
    await s.service.get('agy', { refresh: true });
    expect(s.runs).toHaveLength(3);
    await s.service.get('agy');
    expect(s.runs).toHaveLength(3);
    // Each CLI has its own.
    await s.service.get('opencode');
    expect(s.runs).toEqual(['agy', 'agy', 'agy', 'opencode']);
  });

  it('invalidate drops that CLI\'s kept list only; the next ask reads again', async () => {
    const s = setup();
    await s.service.get('agy');
    await s.service.get('opencode');
    await s.service.get('codex');
    s.service.invalidate('agy');
    s.service.invalidate('claude'); // nothing kept for it: no effect
    await s.service.get('agy');
    await s.service.get('opencode');
    await s.service.get('codex');
    expect(s.runs).toEqual(['agy', 'opencode', 'agy']);
    expect(s.codexReads).toHaveLength(1);
    s.service.invalidate('codex');
    await s.service.get('codex');
    expect(s.codexReads).toHaveLength(2);
  });

  it('a read that began before invalidate is answered but not kept (it may have seen the old CLI)', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const s = setup({ run: async (_t, n) => { if (n === 1) await gate; return ok(AGY_OUT); } });
    const first = s.service.get('agy');
    s.service.invalidate('agy');
    release();
    expect((await first).models).toHaveLength(2);
    await s.service.get('agy');
    expect(s.runs).toHaveLength(2);
    await s.service.get('agy');
    expect(s.runs).toHaveLength(2);
  });

  it('codex is kept the same way', async () => {
    const s = setup();
    await s.service.get('codex');
    s.advance(MODEL_CACHE_MS - 1);
    await s.service.get('codex');
    expect(s.codexReads).toHaveLength(1);
    await s.service.get('codex', { refresh: true });
    expect(s.codexReads).toHaveLength(2);
  });

  it('not installed: the reason, nothing started, and asked again next time', async () => {
    let installed = false;
    const s = setup({ installed: async () => installed });
    expect(await s.service.get('agy')).toMatchObject({ models: [], error: 'agy가 설치되지 않았습니다' });
    expect(await s.service.get('opencode')).toMatchObject({ models: [], error: 'opencode가 설치되지 않았습니다' });
    expect(s.runs).toEqual([]);
    installed = true;
    expect((await s.service.get('agy')).models).toHaveLength(2);
  });

  it('a start that fails to answer in time is a timeout; it is not kept', async () => {
    let timeout = true;
    const s = setup({ run: async () => (timeout ? { code: null, stdout: 'partial\tx\n', timedOut: true } : ok(AGY_OUT)) });
    expect(await s.service.get('agy')).toMatchObject({ models: [], error: '목록을 불러오는 시간이 초과되었습니다' });
    timeout = false;
    expect((await s.service.get('agy')).error).toBeUndefined();
    expect(s.runs).toHaveLength(2);
  });

  it('a failed exit with nothing listed says so; models listed win over an odd exit code', async () => {
    const s = setup({ run: async (_t, n) => (n === 1 ? { code: 1, stdout: 'Error\n', timedOut: false } : n === 2 ? { code: 0, stdout: '', timedOut: false } : { code: 2, stdout: AGY_OUT, timedOut: false }) });
    expect(await s.service.get('agy')).toMatchObject({ models: [], error: '목록을 불러오지 못했습니다' });
    expect(await s.service.get('agy')).toMatchObject({ models: [], error: '목록을 불러오지 못했습니다' });
    const third = await s.service.get('agy');
    expect(third.models).toHaveLength(2);
    expect(third.error).toBeUndefined();
  });

  it('a start that throws is a failed read, and the service goes on', async () => {
    let boom = true;
    const s = setup({ run: async () => { if (boom) throw new Error('spawn exploded'); return ok(AGY_OUT); } });
    expect(await s.service.get('agy')).toMatchObject({ models: [], error: '목록을 불러오지 못했습니다' });
    boom = false;
    expect((await s.service.get('agy')).models).toHaveLength(2);
  });

  it('while the app updates the CLI: nothing is started and the reason is given', async () => {
    let updating = true;
    const s = setup({ blocked: (t) => t === 'agy' && updating });
    expect(await s.service.get('agy')).toMatchObject({ models: [], error: MODEL_LIST_ERRORS.updating });
    expect(s.runs).toEqual([]);
    // Another CLI, claude and codex are not stopped by agy's update.
    expect((await s.service.get('opencode')).models).toHaveLength(2);
    expect((await s.service.get('codex')).models).toHaveLength(1);
    expect((await s.service.get('claude')).models.length).toBeGreaterThan(4);
    updating = false;
    expect((await s.service.get('agy')).models).toHaveLength(2);
  });

  it('a list read before still answers during an update; the error one is not kept', async () => {
    let updating = false;
    const s = setup({ blocked: () => updating });
    await s.service.get('agy');
    updating = true;
    expect((await s.service.get('agy')).models).toHaveLength(2);
    expect((await s.service.get('agy', { refresh: true })).error).toBe(MODEL_LIST_ERRORS.updating);
    expect(s.runs).toHaveLength(1);
    updating = false;
    expect((await s.service.get('agy')).error).toBeUndefined();
  });

  it('an update that begins while it checks the install stops the start', async () => {
    let updating = false;
    const s = setup({ blocked: () => updating, installed: async () => { updating = true; return true; } });
    expect(await s.service.get('agy')).toMatchObject({ models: [], error: MODEL_LIST_ERRORS.updating });
    expect(s.runs).toEqual([]);
  });

  it('requests for one CLI at the same time share one start', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const s = setup({ run: async () => { await gate; return ok(AGY_OUT); } });
    const a = s.service.get('agy');
    const b = s.service.get('agy');
    const c = s.service.get('agy', { refresh: true });
    expect(b).toBe(a);
    expect(c).toBe(a);
    const other = s.service.get('opencode');
    expect(other).not.toBe(a);
    release();
    expect((await a).models).toHaveLength(2);
    await other;
    expect(s.runs).toEqual(['agy', 'opencode']);
  });

  it('settled waits until the CLI it started has ended (and not for other CLIs)', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const s = setup({ run: async (t) => { if (t === 'agy') await gate; return ok(AGY_OUT); } });
    const job = s.service.get('agy');
    let settled = false;
    const wait = s.service.settled('agy').then(() => { settled = true; });
    await s.service.settled('opencode');
    await s.service.settled('claude');
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await wait;
    await job;
    expect(settled).toBe(true);
  });

  it('settled also ends when the read failed', async () => {
    const s = setup({ run: async () => { throw new Error('x'); } });
    const job = s.service.get('agy');
    await s.service.settled('agy');
    expect((await job).error).toBeDefined();
  });
});

describe('invalidateModels (the update route calls it)', () => {
  it('acts on the service in use, for a model CLI; any other name does nothing', async () => {
    const s = setup();
    _useModelServiceForTests(s.service);
    await s.service.get('opencode');
    invalidateModels('shell');
    invalidateModels('cursor');
    await s.service.get('opencode');
    expect(s.runs).toHaveLength(1);
    invalidateModels('opencode');
    await s.service.get('opencode');
    expect(s.runs).toHaveLength(2);
  });
});

describe('modelsSettled (the update route waits on it)', () => {
  it('waits on the service in use for a model CLI, and resolves at once for any other name', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const s = setup({ run: async () => { await gate; return ok(AGY_OUT); } });
    _useModelServiceForTests(s.service);
    const job = s.service.get('opencode');
    let done = false;
    const wait = modelsSettled('opencode').then(() => { done = true; });
    await modelsSettled('shell');
    await modelsSettled('agy');
    await Promise.resolve();
    expect(done).toBe(false);
    release();
    await wait;
    await job;
    expect(done).toBe(true);
  });

  it('an update lock taken before the update route waits finds the read already stopped from starting', async () => {
    // What tools.ts does: take the lock, then wait. A read asked after that never starts the CLI.
    const s = setup({ blocked: (t) => t === 'agy' });
    _useModelServiceForTests(s.service);
    expect(beginToolUpdate('agy')).toBe(true);
    try {
      await modelsSettled('agy');
      expect((await s.service.get('agy')).error).toBe(MODEL_LIST_ERRORS.updating);
    } finally { endToolUpdate('agy'); }
    expect(s.runs).toEqual([]);
  });
});

describe('the real service\'s update check', () => {
  it('reads the app\'s update lock: while agy updates, nothing of agy is started (answered before any lookup)', async () => {
    expect(beginToolUpdate('agy')).toBe(true);
    try {
      expect(await modelService.get('agy')).toMatchObject({ tool: 'agy', models: [], error: MODEL_LIST_ERRORS.updating });
      // claude and codex are no CLI starts: they answer while agy updates.
      expect((await modelService.get('claude')).models.length).toBeGreaterThan(4);
    } finally { endToolUpdate('agy'); }
  });
});
