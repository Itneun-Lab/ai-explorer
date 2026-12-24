import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../store/MetadataStore.js';
import { ConversationTracker, readCodexMeta } from './conversationTracker.js';
import { claudeProjectSlug } from './conversations.js';
import type { Tool } from '../types/session.js';
import type { WorkInfo } from './workState.js';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';

// File times are real (utimes); the run is placed relative to "now".
const NOW = Date.now();
const RUN_START = NOW - 60_000;
const BEFORE = (RUN_START - 10 * 60_000) / 1000;
const DURING = (RUN_START + 5_000) / 1000;

let root: string;
let store: MetadataStore;
let changed: string[];
let tracker: ConversationTracker;
/** Other tabs' work state (none: unknown, counted as maybe working). */
let work: Map<string, WorkInfo>;
const cwd = 'D:\\work\\proj';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ai-explorer-ct-'));
  store = MetadataStore.open(join(root, 'session.db'));
  changed = [];
  work = new Map();
  tracker = new ConversationTracker({
    store,
    claudeProjectsDir: () => join(root, 'claude'),
    codexSessionsDir: () => join(root, 'codex'),
    workInfo: (sid) => work.get(sid) ?? null,
    onChanged: (sid) => changed.push(sid),
  });
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

function tab(id: string, tool: Tool, cli: string | null, status: 'running' | 'orphaned' = 'running'): void {
  store.createSession({ id, tool, cwd, command: tool, cliSessionId: cli }, 1);
  if (status === 'orphaned') store.orphanOne(id, 2);
}

function claudeRecord(id: string, at: number, folder = cwd): void {
  const dir = join(root, 'claude', claudeProjectSlug(folder));
  mkdirSync(dir, { recursive: true });
  const f = join(dir, `${id}.jsonl`);
  writeFileSync(f, '{}\n');
  utimesSync(f, at, at);
}

function codexRecord(id: string, at: number, opts: { day?: string; folder?: string; originator?: string; source?: string } = {}): void {
  const dir = join(root, 'codex', ...(opts.day ?? '2026/12/07').split('/'));
  mkdirSync(dir, { recursive: true });
  const f = join(dir, `rollout-2026-12-07T10-00-00-${id}.jsonl`);
  const meta = { type: 'session_meta', payload: { id, cwd: opts.folder ?? cwd, originator: opts.originator ?? 'codex-tui', source: opts.source ?? 'cli', base_instructions: 'x'.repeat(100_000) } };
  writeFileSync(f, `${JSON.stringify(meta)}\n{"type":"event"}\n`);
  utimesSync(f, at, at);
}

/** A run of `sid` that started at RUN_START and stopped now. */
async function ran(sid: string, state: 'done' | 'input' = 'done'): Promise<void> {
  tracker.onWork(sid, { state, since: NOW, runMs: NOW - RUN_START });
  await tracker.settled();
}

describe('ConversationTracker — claude', () => {
  it('keeps the id whose record was written during the run', async () => {
    tab('t1', 'claude', A);
    claudeRecord(A, DURING);
    claudeRecord(B, DURING);
    await ran('t1');
    expect(store.getSession('t1')?.cliSessionId).toBe(A);
    expect(changed).toEqual([]);
  });

  it('follows /clear: the only new record becomes the id', async () => {
    tab('t1', 'claude', A);
    claudeRecord(A, BEFORE);
    claudeRecord(B, DURING);
    await ran('t1');
    expect(store.getSession('t1')?.cliSessionId).toBe(B);
    expect(changed).toEqual(['t1']);
  });

  it('finds the id of a tab opened before ids existed, leaving out other running tabs’ ids', async () => {
    tab('t1', 'claude', null);
    tab('t2', 'claude', B);
    claudeRecord(A, DURING);
    claudeRecord(B, DURING);
    claudeRecord(C, BEFORE);
    await ran('t1', 'input');
    expect(store.getSession('t1')?.cliSessionId).toBe(A);
  });

  it('the same stop told again (its background work is over) is not followed again', async () => {
    tab('t1', 'claude', A);
    claudeRecord(A, DURING);
    await ran('t1');
    claudeRecord(B, DURING);
    await ran('t1');
    expect(store.getSession('t1')?.cliSessionId).toBe(A);
    expect(changed).toEqual([]);
  });

  it('two unclaimed records written during the run: unsure, the id is cleared', async () => {
    tab('t1', 'claude', A);
    claudeRecord(A, BEFORE);
    claudeRecord(B, DURING);
    claudeRecord(C, DURING);
    await ran('t1');
    expect(store.getSession('t1')?.cliSessionId).toBeNull();
    expect(changed).toEqual(['t1']);
  });

  it('a record a closed or 대기 tab holds is not taken (it may be a claude outside the app)', async () => {
    tab('t1', 'claude', null);
    tab('old', 'claude', B, 'orphaned');
    claudeRecord(B, DURING);
    await ran('t1');
    expect(store.getSession('t1')?.cliSessionId).toBeNull();
    expect(changed).toEqual([]);
  });

  it('nothing changes when the project folder can’t be read, or for a run that wasn’t work', async () => {
    tab('t1', 'claude', A);
    await ran('t1');
    tracker.onWork('t1', { state: 'idle', since: NOW });
    tracker.onWork('t1', { state: 'working', since: NOW });
    tracker.onWork('t1', null);
    await tracker.settled();
    expect(store.getSession('t1')?.cliSessionId).toBe(A);
  });

  it('a run that wrote nothing here keeps the id (nothing says the conversation changed)', async () => {
    tab('t1', 'claude', A);
    claudeRecord(A, BEFORE);
    claudeRecord(C, BEFORE);
    await ran('t1');
    expect(store.getSession('t1')?.cliSessionId).toBe(A);
    expect(changed).toEqual([]);
  });

  it('follows a quick answer after /clear too (a run too short to count as work)', async () => {
    tab('t1', 'claude', A);
    claudeRecord(A, BEFORE);
    claudeRecord(B, DURING);
    tracker.onWork('t1', { state: 'idle', since: NOW, runMs: 1500 });
    await tracker.settled();
    // The record was written well before this short run: not this run's.
    expect(store.getSession('t1')?.cliSessionId).toBe(A);
    tracker.onWork('t1', { state: 'idle', since: NOW, runMs: NOW - RUN_START });
    await tracker.settled();
    expect(store.getSession('t1')?.cliSessionId).toBe(B);
  });

  it('only top-level <uuid>.jsonl records count; ended tabs and other tools are left alone', async () => {
    tab('t1', 'claude', null);
    const dir = join(root, 'claude', claudeProjectSlug(cwd));
    mkdirSync(join(dir, A, 'subagents'), { recursive: true });
    writeFileSync(join(dir, A, 'subagents', 'agent-1.jsonl'), '{}\n');
    writeFileSync(join(dir, 'notes.jsonl'), '{}\n');
    claudeRecord(B, DURING);
    await ran('t1');
    expect(store.getSession('t1')?.cliSessionId).toBe(B);

    tab('s', 'shell', null);
    tab('gone', 'claude', null, 'orphaned');
    await ran('s');
    await ran('gone');
    expect(store.getSession('s')?.cliSessionId).toBeNull();
    expect(store.getSession('gone')?.cliSessionId).toBeNull();
  });
});

describe('ConversationTracker — tabs whose CLI signals', () => {
  it('leaves a signalled tab alone: its id comes from the signals, not from the files', async () => {
    const signalled = new Set<string>();
    const t2 = new ConversationTracker({
      store,
      claudeProjectsDir: () => join(root, 'claude'),
      codexSessionsDir: () => join(root, 'codex'),
      workInfo: () => null,
      signalled: (sid) => signalled.has(sid),
      onChanged: (sid) => changed.push(sid),
    });
    tab('t1', 'claude', A);
    claudeRecord(B, DURING);            // a /clear: the old rule would take B
    signalled.add('t1');
    t2.onWork('t1', { state: 'done', since: NOW, runMs: NOW - RUN_START });
    await t2.settled();
    expect(store.getSession('t1')?.cliSessionId).toBe(A);
    expect(changed).toEqual([]);
    // the same tab before it signalled (or with the setting off) is followed as ever
    signalled.clear();
    t2.onWork('t1', { state: 'done', since: NOW, runMs: NOW - RUN_START });
    await t2.settled();
    expect(store.getSession('t1')?.cliSessionId).toBe(B);
  });
});

describe('ConversationTracker — codex', () => {
  it('keeps the current id, even when its file is in an old day folder', async () => {
    tab('t1', 'codex', A);
    codexRecord(A, DURING, { day: '2026/10/01' });
    for (let d = 1; d <= 8; d++) codexRecord(`dddddddd-0000-4000-8000-00000000000${d}`, BEFORE, { day: `2026/12/0${d}` });
    await ran('t1');
    expect(store.getSession('t1')?.cliSessionId).toBe(A);
    expect(changed).toEqual([]);
  });

  it('takes the one interactive session in the same folder; codex exec, other folders and editors don’t count', async () => {
    tab('t1', 'codex', null);
    codexRecord(A, DURING);
    codexRecord(B, DURING, { originator: 'codex_exec', source: 'exec' });
    codexRecord(C, DURING, { folder: 'D:\\elsewhere' });
    codexRecord('eeeeeeee-0000-4000-8000-000000000005', DURING, { source: 'vscode' });
    await ran('t1');
    expect(store.getSession('t1')?.cliSessionId).toBe(A);
  });

  it('another codex tab in this folder worked meanwhile with no id: its session could be the one, unsure', async () => {
    tab('t1', 'codex', null);
    tab('t2', 'codex', null);
    work.set('t2', { state: 'done', since: NOW - 1000, runMs: 20_000 });
    codexRecord(B, DURING); // t1's own write not seen (yet): B may be t2's
    await ran('t1');
    expect(store.getSession('t1')?.cliSessionId).toBeNull();

    // t2 still working, or with no work state at all: the same.
    work.set('t2', { state: 'working', since: RUN_START - 60_000 });
    await ran('t1');
    expect(store.getSession('t1')?.cliSessionId).toBeNull();
    work.delete('t2');
    await ran('t1');
    expect(store.getSession('t1')?.cliSessionId).toBeNull();
  });

  it('other codex tabs in this folder that rested all along, or whose own id was written, don’t stand in the way', async () => {
    tab('t1', 'codex', null);
    tab('rest', 'codex', null);
    tab('t3', 'codex', C);
    work.set('rest', { state: 'done', since: RUN_START - 60_000, runMs: 5000 });
    work.set('t3', { state: 'done', since: NOW - 500, runMs: 9000 });
    codexRecord(A, DURING);
    codexRecord(C, DURING);
    await ran('t1');
    expect(store.getSession('t1')?.cliSessionId).toBe(A);
  });

  it('the same folder written differently still matches', async () => {
    tab('t1', 'codex', null);
    codexRecord(A, DURING, { folder: 'd:/work/proj/' });
    await ran('t1');
    expect(store.getSession('t1')?.cliSessionId).toBe(process.platform === 'win32' ? A : null);
  });

  it('no sessions folder yet: nothing found, nothing changes', async () => {
    tab('t1', 'codex', null);
    await ran('t1');
    expect(store.getSession('t1')?.cliSessionId).toBeNull();
    expect(changed).toEqual([]);
  });

  it('reads only the first line of a rollout', async () => {
    codexRecord(A, DURING);
    const meta = await readCodexMeta(join(root, 'codex', '2026', '12', '07', `rollout-2026-12-07T10-00-00-${A}.jsonl`));
    expect(meta).toMatchObject({ id: A, cwd, originator: 'codex-tui', source: 'cli' });
    const bad = join(root, 'bad.jsonl');
    writeFileSync(bad, 'not json\n');
    expect(await readCodexMeta(bad)).toBeNull();
  });
});
