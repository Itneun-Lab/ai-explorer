import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LIST_COMMANDS, parseAgyModels, parseCodexCache, parseOpencodeModels, readCodexCache, runListCommand,
  type ListProcess,
} from './modelLists.js';

/** `agy models` as the CLI prints it: a status line, then `id<TAB>name`. */
const AGY_OUT = [
  'Fetching available models...',
  'gemini-3-pro-high\tGemini 3 Pro (High)',
  'gemini-3-pro-low\tGemini 3 Pro (Low)',
  'claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)',
  '',
].join('\n');

describe('parseAgyModels', () => {
  it('takes only the lines with a tab: id and display name; the first line is dropped', () => {
    expect(parseAgyModels(AGY_OUT)).toEqual([
      { id: 'gemini-3-pro-high', label: 'Gemini 3 Pro (High)' },
      { id: 'gemini-3-pro-low', label: 'Gemini 3 Pro (Low)' },
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (Thinking)' },
    ]);
  });

  it('reads Windows line ends and colour codes, and uses the id when the name is empty', () => {
    const out = 'Fetching available models...\r\n\x1b[32mgemini-x\tGemini X\x1b[0m\r\nplain-id\t\r\n';
    expect(parseAgyModels(out)).toEqual([
      { id: 'gemini-x', label: 'Gemini X' },
      { id: 'plain-id', label: 'plain-id' },
    ]);
  });

  it('leaves out an id that could not go on a command line, and a repeated id', () => {
    const out = ['ok\tOK', '--flag\tFlag', 'a b\tSpace', 'a&b\tAmp', 'ok\tAgain', '\tno id'].join('\n');
    expect(parseAgyModels(out)).toEqual([{ id: 'ok', label: 'OK' }]);
  });

  it('nothing printed, or no tab line, is an empty list', () => {
    expect(parseAgyModels('')).toEqual([]);
    expect(parseAgyModels('Fetching available models...\nError: not signed in\n')).toEqual([]);
  });
});

describe('parseOpencodeModels', () => {
  it('one provider/model per line; blank lines, lines with spaces and repeats are dropped', () => {
    const out = 'opencode/big-pickle\nanthropic/claude-sonnet-4-5\n\nsome notice with spaces\nopencode/big-pickle\n';
    expect(parseOpencodeModels(out)).toEqual([
      { id: 'opencode/big-pickle', label: 'opencode/big-pickle' },
      { id: 'anthropic/claude-sonnet-4-5', label: 'anthropic/claude-sonnet-4-5' },
    ]);
  });

  it('Windows line ends do not stay on the ids', () => {
    expect(parseOpencodeModels('a/b\r\nc/d\r\n').map((m) => m.id)).toEqual(['a/b', 'c/d']);
  });

  it('ids that fail the model check are dropped', () => {
    expect(parseOpencodeModels('-x\n&a\nfine/one\n').map((m) => m.id)).toEqual(['fine/one']);
  });
});

const levels = (...e: string[]) => e.map((effort) => ({ effort, description: `${effort} text` }));
const CODEX = {
  fetched_at: '2026-12-21T00:00:00Z',
  models: [
    { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', supported_reasoning_levels: levels('low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent') },
    { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', supported_reasoning_levels: levels('low', 'high') },
    { slug: 'gpt-reserve', display_name: 'GPT-Reserve', visibility: 'hide', supported_reasoning_levels: levels('low') },
    { slug: 'no-levels', supported_reasoning_levels: [] },
    { slug: 'odd levels', display_name: 'x', supported_reasoning_levels: levels('low') },
  ],
};

describe('parseCodexCache', () => {
  it('slug, display name and each model\'s own effort list; hidden and invalid models are left out', () => {
    const r = parseCodexCache(JSON.stringify(CODEX))!;
    expect(r.models).toEqual([
      { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra' },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' },
      { id: 'no-levels', label: 'no-levels' },
    ]);
    expect(r.effortsByModel).toEqual({
      'gpt-6.3-astra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
      'gpt-6.2-sol': ['low', 'high'],
    });
  });

  it('an effort that isn\'t a plain lower-case word is dropped from the list', () => {
    const text = JSON.stringify({ models: [{ slug: 'm', supported_reasoning_levels: levels('low', 'Hi-gh', 'a b', 'x'.repeat(17)) }] });
    expect(parseCodexCache(text)?.effortsByModel).toEqual({ m: ['low'] });
  });

  it('broken text or another shape is null; an empty models list is an empty list', () => {
    expect(parseCodexCache('{ not json')).toBeNull();
    expect(parseCodexCache('[]')).toBeNull();
    expect(parseCodexCache('{"models":"x"}')).toBeNull();
    expect(parseCodexCache('{}')).toBeNull();
    expect(parseCodexCache('{"models":[]}')).toEqual({ models: [], effortsByModel: {} });
  });
});

describe('readCodexCache', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ai-explorer-codexcache-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('reads the file; a missing or broken file is null', async () => {
    const ok = join(dir, 'models_cache.json');
    writeFileSync(ok, JSON.stringify(CODEX));
    expect((await readCodexCache(ok))?.models[0]?.id).toBe('gpt-6.3-astra');
    expect(await readCodexCache(join(dir, 'nope.json'))).toBeNull();
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, '{"models": [');
    expect(await readCodexCache(broken)).toBeNull();
    expect(await readCodexCache(dir)).toBeNull(); // a folder, not a file
  });
});

/** A child process stand-in: no pid, so nothing real is ever killed. */
function fakeChild(): EventEmitter & { stdout: PassThrough } {
  return Object.assign(new EventEmitter(), { stdout: new PassThrough() });
}

describe('runListCommand', () => {
  it('starts the command it is given and reads stdout as UTF-8 across chunks until close', async () => {
    const child = fakeChild();
    const started: string[] = [];
    const proc: ListProcess = {
      start: (c) => { started.push(c); return child as unknown as ChildProcess; },
      kill: async () => { throw new Error('no kill expected'); },
    };
    const p = runListCommand(LIST_COMMANDS.agy, 5000, proc);
    const bytes = Buffer.from('id\t한글\n', 'utf8');
    child.stdout.on('end', () => { child.emit('exit', 0); child.emit('close', 0); });
    child.stdout.write(bytes.subarray(0, 4)); // splits 한
    child.stdout.write(bytes.subarray(4));
    child.stdout.end();
    expect(await p).toEqual({ code: 0, stdout: 'id\t한글\n', timedOut: false });
    expect(started).toEqual(['agy models']);
  });

  it('the commands are fixed text', () => {
    expect(LIST_COMMANDS).toEqual({ agy: 'agy models', opencode: 'opencode models' });
  });

  it('a non-zero exit code comes back with what was printed', async () => {
    const child = fakeChild();
    const proc: ListProcess = { start: () => child as unknown as ChildProcess, kill: async () => undefined };
    const p = runListCommand('x', 5000, proc);
    child.stdout.write('partial');
    child.stdout.end();
    child.emit('exit', 3);
    child.emit('close', 3);
    expect(await p).toEqual({ code: 3, stdout: 'partial', timedOut: false });
  });

  it('on timeout resolves only once the tree is ended, though cmd.exe closes first', async () => {
    const child = fakeChild();
    let killEnded = false;
    const proc: ListProcess = {
      start: () => child as unknown as ChildProcess,
      kill: async (c) => {
        // taskkill ends cmd.exe, whose exit/close arrive before taskkill returns.
        c.emit('exit', 1);
        c.emit('close', 1);
        await new Promise((r) => setTimeout(r, 30));
        killEnded = true;
      },
    };
    const r = await runListCommand('x', 10, proc);
    expect(r).toMatchObject({ code: null, timedOut: true });
    expect(killEnded).toBe(true);
  });

  it('a process that can\'t start is a failed run, not a hang or a throw', async () => {
    const child = fakeChild();
    const proc: ListProcess = { start: () => child as unknown as ChildProcess, kill: async () => undefined };
    const p = runListCommand('x', 5000, proc);
    child.emit('error', new Error('spawn ENOENT'));
    expect(await p).toEqual({ code: null, stdout: '', timedOut: false });
  });
});
