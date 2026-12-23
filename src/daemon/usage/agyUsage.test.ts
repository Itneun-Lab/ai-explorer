import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { AGY_USAGE_COMMAND, agyJson, agyWindows, fetchAgyUsage, runAgyUsage, type AgyProcess, type AgyRunResult } from './agyUsage.js';

const NOW = Date.parse('2026-12-07T02:00:00Z');

/** agy's usage answer on this PC (2026-12-07; `agy usage --json` gives the
 *  same shape as `agy -p /usage --output-format json`), descriptions trimmed. */
const REAL = JSON.stringify({
  conversation_id: '', status: 'SUCCESS', response: 'Gemini Models\tWeekly Limit Remaining\t79%\t…\n', num_turns: 0,
  command: { name: 'usage', data: { description: '', groups: [
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.7902376055717468, reset_time: '2026-12-13T00:13:22Z' },
      { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.8834779858589172, reset_time: '2026-12-07T05:33:44Z' },
    ] },
    { name: 'Claude and GPT models', buckets: [
      { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
      { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
    ] },
  ] } },
});

const run = (r: Partial<AgyRunResult>) => () => Promise.resolve({ code: 0, stdout: '', timedOut: false, ...r });
const deps = (r: Partial<AgyRunResult>, installed = true) => ({ installed: () => Promise.resolve(installed), run: run(r), now: () => NOW });

describe('fetchAgyUsage', () => {
  it('maps the real answer: 5-hour first in each group, epoch resets left out', async () => {
    const r = await fetchAgyUsage(deps({ stdout: `${REAL}\r\n` }));
    expect(r).toMatchObject({ tool: 'agy', ok: true, notes: [] });
    expect(r.account).toBeUndefined();
    expect(r.windows.map((w) => [w.id, w.label, Math.round(w.usedPct ?? -1), w.resetsAt, w.durationSec])).toEqual([
      ['gemini-5h', 'Gemini · 5시간', 12, '2026-12-07T05:33:44Z', 18000],
      ['gemini-weekly', 'Gemini · 주간', 21, '2026-12-13T00:13:22Z', 604800],
      ['3p-5h', 'Claude and GPT · 5시간', 0, null, 18000],
      ['3p-weekly', 'Claude and GPT · 주간', 0, null, 604800],
    ]);
  });

  it('finds the JSON after other output lines, braces in them included', async () => {
    const r = await fetchAgyUsage(deps({ stdout: `Checking for updates…\n${REAL}` }));
    expect(r.ok).toBe(true);
    expect(agyJson(`[warn] config {x}\n${REAL}\n[done] {ok}`)).toMatchObject({ status: 'SUCCESS' });
    expect(agyJson('no json here')).toBeNull();
  });

  it('asks with the usage subcommand, not a prompt the model could get', () => {
    expect(AGY_USAGE_COMMAND).toBe('agy usage --json');
  });

  it('not on PATH: says so without starting agy (cmd.exe exits 1 there on some Windows)', async () => {
    let runs = 0;
    const counted = { installed: () => Promise.resolve(false), run: () => { runs++; return run({ code: 1 })(); }, now: () => NOW };
    const r = await fetchAgyUsage(counted);
    expect(r).toMatchObject({ ok: false, problem: 'not-installed', message: 'agy가 설치되어 있지 않습니다.' });
    expect(runs).toBe(0);
    // A check that fails does not stop the reading.
    const unsure = await fetchAgyUsage({ installed: () => Promise.reject(new Error('x')), run: run({ stdout: REAL }), now: () => NOW });
    expect(unsure.ok).toBe(true);
  });

  it('not installed (cmd.exe 9009), timeout, unreadable output', async () => {
    expect((await fetchAgyUsage(deps({ code: 9009 }))).problem).toBe('not-installed');
    expect((await fetchAgyUsage(deps({ code: null, timedOut: true }))).problem).toBe('error');
    expect((await fetchAgyUsage(deps({ code: 1, stdout: 'boom' }))).problem).toBe('error');
  });

  it('API key sign-in has no quota; other failures do not echo agy text', async () => {
    const key = JSON.stringify({ status: 'ERROR', error: '/usage is not supported when authenticated with GEMINI_API_KEY' });
    expect((await fetchAgyUsage(deps({ stdout: key }))).problem).toBe('api-key');
    const other = await fetchAgyUsage(deps({ stdout: JSON.stringify({ status: 'ERROR', error: 'token=secret' }) }));
    expect(other.problem).toBe('error');
    expect(other.message).not.toContain('secret');
  });

  it('SUCCESS without buckets is an error', async () => {
    const empty = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } });
    expect((await fetchAgyUsage(deps({ stdout: empty }))).problem).toBe('error');
  });
});

/** A child process stand-in: no pid, so nothing real is ever killed. */
function fakeChild(): EventEmitter & { stdout: PassThrough } {
  return Object.assign(new EventEmitter(), { stdout: new PassThrough() });
}

describe('runAgyUsage', () => {
  it('reads stdout as UTF-8 across chunk boundaries and ends on close', async () => {
    const child = fakeChild();
    const proc: AgyProcess = { start: () => child as unknown as ChildProcess, kill: async () => { throw new Error('no kill expected'); } };
    const p = runAgyUsage(5000, proc);
    const bytes = Buffer.from('{"a":"한"}', 'utf8');
    child.stdout.on('end', () => { child.emit('exit', 0); child.emit('close', 0); });
    child.stdout.write(bytes.subarray(0, 7)); // splits 한 (bytes 6–8)
    child.stdout.write(bytes.subarray(7));
    child.stdout.end();
    expect(await p).toEqual({ code: 0, stdout: '{"a":"한"}', timedOut: false });
  });

  it('on timeout resolves only once the tree is ended, though cmd.exe closes first', async () => {
    const child = fakeChild();
    let killEnded = false;
    const proc: AgyProcess = {
      start: () => child as unknown as ChildProcess,
      kill: async (c) => {
        // taskkill ends cmd.exe, whose exit/close arrive before taskkill returns.
        c.emit('exit', 1);
        c.emit('close', 1);
        await new Promise((r) => setTimeout(r, 30));
        killEnded = true;
      },
    };
    const r = await runAgyUsage(10, proc);
    expect(r.timedOut).toBe(true);
    expect(killEnded).toBe(true);
  });
});

describe('agyWindows', () => {
  it('one group: no group name; disabled buckets shown without numbers; bad buckets skipped', () => {
    expect(agyWindows({ groups: [{ name: 'Gemini Models', buckets: [
      { id: 'a', window: 'weekly', disabled: true, reset_time: '2026-12-13T00:00:00Z' },
      { id: 'b', window: '5h', remaining_fraction: null },
      { window: '5h', remaining_fraction: 0.5 },
      { id: 'c', window: 'daily', remaining_fraction: 0.25, reset_time: '2026-12-08T00:00:00Z' },
    ] }] })).toEqual([
      { id: 'a', label: '주간 (꺼짐)', usedPct: null, resetsAt: null, durationSec: 604800 },
      { id: 'c', label: 'daily', usedPct: 75, resetsAt: '2026-12-08T00:00:00Z', durationSec: null },
    ]);
    expect(agyWindows(null)).toEqual([]);
  });
});
