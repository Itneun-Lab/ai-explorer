import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ContextMonitor, parseClaudeTail, parseCodexTail, readTail, type ContextItem,
} from './contextMonitor.js';
import { claudeProjectSlug } from './conversations.js';
import type { WorkInfo } from './workState.js';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';

function claudeLine(usage: Record<string, number>, extra: Record<string, unknown> = {}, model = 'claude-opus-5-5'): string {
  return JSON.stringify({ type: 'assistant', isSidechain: false, message: { model, usage }, ...extra });
}
const u = (input: number, read: number, create: number) =>
  ({ input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: create, output_tokens: 205 });

function codexLine(info: unknown, outer = 'event_msg'): string {
  return JSON.stringify({ timestamp: 't', type: outer, payload: { type: 'token_count', info, rate_limits: {} } });
}
const cinfo = (input: number, output: number, win: number | null) => ({
  total_token_usage: { input_tokens: 1 },
  last_token_usage: { input_tokens: input, cached_input_tokens: 5, output_tokens: output, total_tokens: input + output },
  ...(win === null ? {} : { model_context_window: win }),
});

describe('parseClaudeTail', () => {
  it('sums input + cache read + cache creation of the last assistant line', () => {
    const text = [claudeLine(u(1, 10, 1)), claudeLine(u(2, 152_004, 589))].join('\n');
    expect(parseClaudeTail(text)).toEqual({ used: 152_595, window: null });
  });

  it('skips other lines, sub-agents, synthetic and zero-usage lines', () => {
    const text = [
      claudeLine(u(2, 90_000, 0)),
      claudeLine(u(2, 500_000, 0), { isSidechain: true }),
      claudeLine(u(9, 9, 9), {}, '<synthetic>'),
      claudeLine(u(0, 0, 0)),
      JSON.stringify({ type: 'user', message: { usage: u(5, 5, 5) } }),
      JSON.stringify({ type: 'system', note: '"usage"' }),
      'not json "usage"',
      '',
    ].join('\n');
    expect(parseClaudeTail(text)).toEqual({ used: 90_002, window: null });
  });

  it('gives no window unless the model says [1m]', () => {
    expect(parseClaudeTail(claudeLine(u(1, 250_000, 0)))).toEqual({ used: 250_001, window: null });
    expect(parseClaudeTail(claudeLine(u(1, 1000, 0), {}, 'claude-opus-5-5[1m]'))).toEqual({ used: 1001, window: 1_000_000 });
  });

  it('is null when nothing usable is there', () => {
    expect(parseClaudeTail('')).toBeNull();
    expect(parseClaudeTail(JSON.stringify({ type: 'user' }))).toBeNull();
  });
});

describe('parseCodexTail', () => {
  it('takes the last token_count with an info: input + output, window from the file', () => {
    const text = [codexLine(cinfo(100, 10, 475_000)), codexLine(cinfo(180_316, 226, 475_000)), codexLine(null)].join('\n');
    expect(parseCodexTail(text)).toEqual({ used: 180_542, window: 475_000 });
  });

  it('matches on payload.type, not the outer type; window null when absent', () => {
    expect(parseCodexTail(codexLine(cinfo(50, 5, null), 'something_else'))).toEqual({ used: 55, window: null });
  });

  it('ignores broken lines and other payloads', () => {
    const text = [
      JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'token_count' } }),
      '{"payload": token_count',
    ].join('\n');
    expect(parseCodexTail(text)).toBeNull();
  });
});

describe('ContextMonitor', () => {
  let root: string;
  let rows: Array<{ id: string; tool: 'claude' | 'codex' | 'shell'; cwd: string; command: string | null; cliSessionId: string | null }>;
  let codexFiles: Map<string, string>;
  let workListeners: Set<(sid: string, info: WorkInfo | null) => void>;
  let mon: ContextMonitor;
  let got: ContextItem[];
  const cwd = 'D:\\work\\proj';

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ai-explorer-cx-'));
    rows = [];
    codexFiles = new Map();
    workListeners = new Set();
    got = [];
    mon = new ContextMonitor({
      sm: { onWorkState: (cb) => { workListeners.add(cb); return () => { workListeners.delete(cb); }; } },
      running: () => rows,
      claudeProjectsDir: () => join(root, 'claude'),
      codexFile: async (id) => codexFiles.get(id) ?? null,
      now: () => 1000,
    });
    mon.onChange((i) => got.push(i));
  });
  afterEach(async () => { mon.stop(); await rm(root, { recursive: true, force: true }); });

  async function claudeFile(id: string, lines: string[]): Promise<string> {
    const dir = join(root, 'claude', claudeProjectSlug(cwd));
    await mkdir(dir, { recursive: true });
    const f = join(dir, `${id}.jsonl`);
    await writeFile(f, lines.join('\n') + '\n');
    return f;
  }

  it('reads a claude tab, reports changes only, and drops the tab when it ends', async () => {
    rows.push({ id: 't1', tool: 'claude', cwd, command: 'claude', cliSessionId: A });
    const f = await claudeFile(A, ['{"type":"user"}', claudeLine(u(2, 152_004, 589))]);
    await mon.scan();
    expect(got).toEqual([expect.objectContaining({ id: 't1', used: 152_595, window: null })]);
    expect(mon.snapshot()).toHaveLength(1);

    await mon.scan(); // unchanged file: nothing sent
    expect(got).toHaveLength(1);

    await appendFile(f, claudeLine(u(2, 160_000, 0)) + '\n');
    await mon.scan();
    expect(got.at(-1)).toMatchObject({ id: 't1', used: 160_002 });

    await appendFile(f, '{"type":"system"}\n'); // changed file, no new usage: value kept
    await mon.scan();
    expect(got).toHaveLength(2);
    expect(mon.snapshot()[0]).toMatchObject({ used: 160_002 });

    rows.length = 0;
    await mon.scan();
    expect(got.at(-1)).toEqual({ id: 't1', used: null, window: null, at: 0 });
    expect(mon.snapshot()).toEqual([]);
  });

  it('follows a codex tab to its new conversation (/new), without waiting out the old one’s retry', async () => {
    rows.push({ id: 'c1', tool: 'codex', cwd, command: 'codex', cliSessionId: A });
    const fa = join(root, 'rollout-a.jsonl');
    const fb = join(root, 'rollout-b.jsonl');
    await writeFile(fa, codexLine(cinfo(180_000, 500, 400_000)) + '\n');
    await writeFile(fb, codexLine(cinfo(3_000, 100, 400_000)) + '\n');
    codexFiles.set(A, fa);
    await mon.scan();
    expect(mon.snapshot()[0]).toMatchObject({ used: 180_500 });

    rows[0]!.cliSessionId = B;       // its file is not there yet: no value, not the old one
    await mon.scan();
    expect(mon.snapshot()).toEqual([]);
    expect(got.at(-1)).toMatchObject({ id: 'c1', used: null });

    rows[0]!.cliSessionId = A;       // B's retry wait does not hold back another conversation
    await mon.scan();
    expect(mon.snapshot()[0]).toMatchObject({ used: 180_500 });
    codexFiles.set(B, fb);
    rows[0]!.cliSessionId = B;
    await mon.scan();
    expect(mon.snapshot()[0]).toMatchObject({ used: 3_100 });
  });

  it('reads the codex tab through the file lookup and retries a missing file later', async () => {
    rows.push({ id: 'c1', tool: 'codex', cwd, command: 'codex', cliSessionId: B });
    await mon.scan();
    expect(got).toEqual([]);
    const f = join(root, 'rollout-x.jsonl');
    await writeFile(f, `${codexLine(cinfo(180_316, 226, 475_000))}\n`);
    codexFiles.set(B, f);
    // The lookup failed at now=1000: it waits before asking again.
    await mon.scan();
    expect(got).toEqual([]);
    const later = new ContextMonitor({
      sm: { onWorkState: () => () => {} }, running: () => rows,
      claudeProjectsDir: () => join(root, 'claude'), codexFile: async (id) => codexFiles.get(id) ?? null, now: () => 1000,
    });
    later.onChange((i) => got.push(i));
    await later.scan();
    expect(got).toEqual([expect.objectContaining({ id: 'c1', used: 180_542, window: 475_000 })]);
  });

  it('shows nothing for shell tabs, other commands, tabs without a conversation id, or a missing file', async () => {
    rows.push(
      { id: 's', tool: 'shell', cwd, command: null, cliSessionId: A },
      { id: 'w', tool: 'claude', cwd, command: 'wrapper', cliSessionId: A },
      { id: 'n', tool: 'claude', cwd, command: 'claude', cliSessionId: null },
      { id: 'm', tool: 'claude', cwd, command: 'claude', cliSessionId: B },
    );
    await claudeFile(A, [claudeLine(u(1, 1, 1))]);
    await mon.scan();
    expect(got).toEqual([]);
  });

  it('re-reads a tab when its work state ends, without touching the others', async () => {
    rows.push(
      { id: 't1', tool: 'claude', cwd, command: 'claude', cliSessionId: A },
      { id: 't2', tool: 'claude', cwd, command: 'claude', cliSessionId: B },
    );
    const f = await claudeFile(A, [claudeLine(u(1, 100, 0))]);
    await claudeFile(B, [claudeLine(u(1, 200, 0))]);
    mon.start();
    await mon.scan();
    got.length = 0;
    await appendFile(f, claudeLine(u(1, 300, 0)) + '\n');
    for (const cb of workListeners) cb('t1', { state: 'done', since: 1 });
    await mon.scan(); // queued after the work-state scan
    expect(got).toEqual([expect.objectContaining({ id: 't1', used: 301 })]);
  });
});

describe('ContextMonitor — agy (from its signals)', () => {
  let ctx: Map<string, { used: number; window: number; at: number } | null>;
  let rows: Array<{ id: string; tool: string; cwd: string; command: string | null; cliSessionId: string | null }>;
  let mon: ContextMonitor;
  let got: ContextItem[];
  beforeEach(() => {
    ctx = new Map();
    rows = [];
    got = [];
    mon = new ContextMonitor({
      sm: { onWorkState: () => () => {} },
      running: () => rows as never,
      claudeProjectsDir: () => 'nowhere',
      codexFile: async () => null,
      agyContext: (id) => ctx.get(id) ?? null,
      now: () => 1000,
    });
    mon.onChange((i) => got.push(i));
  });
  afterEach(() => mon.stop());

  it('shows what the last signal said, once per change, and drops the tab when it ends', async () => {
    rows.push({ id: 'a', tool: 'agy', cwd: 'x', command: 'agy', cliSessionId: null });
    await mon.scan();
    expect(got).toEqual([]);                          // no signal yet
    ctx.set('a', { used: 41_662, window: 1_048_576, at: 5 });
    await mon.scan();
    expect(got).toEqual([{ id: 'a', used: 41_662, window: 1_048_576, at: 5 }]);
    await mon.scan();                                 // same: not sent again
    expect(got).toHaveLength(1);
    ctx.set('a', { used: 50_000, window: 1_048_576, at: 9 });
    await mon.scan();
    expect(got.at(-1)).toMatchObject({ id: 'a', used: 50_000 });
    rows.length = 0;
    await mon.scan();
    expect(got.at(-1)).toEqual({ id: 'a', used: null, window: null, at: 0 });
    expect(mon.snapshot()).toEqual([]);
  });

  it('an agy tab run as another command, or with no signal source, shows nothing', async () => {
    rows.push({ id: 'w', tool: 'agy', cwd: 'x', command: 'wrapper', cliSessionId: null });
    ctx.set('w', { used: 1, window: 2, at: 1 });
    await mon.scan();
    expect(got).toEqual([]);
  });
});

describe('readTail', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'ai-explorer-cx-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('returns whole short files, drops the partial first line of long ones, null when missing', async () => {
    const f = join(root, 'a.jsonl');
    await writeFile(f, 'one\ntwo\nthree\n');
    expect(await readTail(f, 1024)).toBe('one\ntwo\nthree\n');
    expect(await readTail(f, 9)).toBe('three\n'); // starts inside "two"
    expect(await readTail(join(root, 'none.jsonl'))).toBeNull();
  });
});
