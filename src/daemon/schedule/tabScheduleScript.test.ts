/**
 * The tab-schedule skill's script (resources/skills/tab-schedule) against the
 * real request folder handling (tabRequests.ts) with a fake service: what the
 * script sends is what the app reads, Korean included, and its exit codes.
 * Windows only (Windows PowerShell 5.1, as the CLIs run it).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { watchTabRequests, type TabRequestDeps } from './tabRequests.js';
import type { ScheduleView } from './ScheduleService.js';

const SCRIPT = resolve(__dirname, '..', '..', '..', 'resources', 'skills', 'tab-schedule', 'scripts', 'tab-schedule.ps1');

let root: string;
let reqDir: string;
let stop: (() => void) | null = null;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ai-explorer-tabsched-'));
  reqDir = join(root, 'tab-requests');
});
afterEach(() => {
  stop?.();
  stop = null;
  rmSync(root, { recursive: true, force: true });
});

const view = (over: Partial<ScheduleView> = {}): ScheduleView => ({
  id: 'sch1', name: '야간 시험', when: { kind: 'daily', timeHm: '22:03', days: 1 << 1 }, prompt: '프롬프트',
  enabled: true, createdAt: 0, nextAt: new Date('2026-12-07T22:03').getTime(),
  target: { sessionId: 'tab-a', label: '야간', state: 'running' }, running: null, watching: false, lastRun: null, ...over,
});

function app(): { calls: unknown[][] } {
  const calls: unknown[][] = [];
  const deps: TabRequestDeps = {
    tabNonceMatches: (tab, nonce) => tab === 'tab-a' && nonce === 'n-a',
    service: {
      list: (s) => { calls.push(['list', s]); return [view()]; },
      runs: (l, s) => { calls.push(['runs', l, s]); return []; },
      add: (input, s) => { calls.push(['add', input, s]); return { ok: true, schedule: view({ name: input.name, prompt: input.prompt }), existed: false }; },
      setEnabled: (id, on, s) => { calls.push(['setEnabled', id, on, s]); return { ok: true, schedule: view({ enabled: on }) }; },
      runNow: (id, s) => { calls.push(['runNow', id, s]); return { ok: true }; },
      remove: (id, s) => { calls.push(['remove', id, s]); return { ok: false, error: 'not-found', message: '그 예약이 없습니다.' }; },
    },
  };
  stop = watchTabRequests(reqDir, deps);
  return { calls };
}

/** Runs the script as a tab would. `tab`: the tab's variables (default: tab-a
 *  with its nonce and the request folder); {} = not an AI Explorer tab. */
function run(args: string[], tab?: { id: string; nonce: string; dir?: string } | Record<string, never>):
  Promise<{ code: number; out: string }> {
  const e: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ['AIE_TAB_ID', 'AIE_TAB_NONCE', 'AIE_REQUEST_DIR']) delete e[k];
  const t = tab ?? { id: 'tab-a', nonce: 'n-a' };
  if ('id' in t) {
    e['AIE_TAB_ID'] = t.id;
    e['AIE_TAB_NONCE'] = t.nonce;
    e['AIE_REQUEST_DIR'] = t.dir ?? reqDir;
  }
  return new Promise((done) => {
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, ...args], { env: e, timeout: 30_000 },
      (err, stdout) => done({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: stdout.trim() }));
  });
}

describe.skipIf(process.platform !== 'win32')('tab-schedule.ps1', () => {
  it('add: the name, the UTF-8 prompt and the days reach the app; the reply prints as ASCII', async () => {
    const { calls } = app();
    const file = join(root, 'prompt.txt');
    const prompt = '야간 시험을 진행해줘.\n끝나면 결과를 보고 — “요약” 포함 😀';
    writeFileSync(file, prompt, 'utf8');
    const r = await run(['add', '-Name', '야간 시험', '-Daily', '22:03', '-Days', 'mon', '-PromptFile', file]);
    expect(r.code).toBe(0);
    expect(/^[\x20-\x7e]+$/.test(r.out)).toBe(true);
    const reply = JSON.parse(r.out) as { ok: boolean; schedule: { name: string; nextLocal: string } };
    expect(reply.ok).toBe(true);
    expect(reply.schedule.name).toBe('야간 시험');
    expect(calls).toEqual([['add', { name: '야간 시험', prompt, daily: '22:03', days: ['mon'] }, 'tab-a']]);
    expect(readdirSync(reqDir)).toEqual([]);
  }, 40_000);

  it('a once schedule, list, and a refused remove (exit 1 with the message)', async () => {
    const { calls } = app();
    const file = join(root, 'p.txt');
    writeFileSync(file, 'x');
    expect((await run(['add', '-Name', 'n', '-At', '2026-12-08 15:00', '-PromptFile', file])).code).toBe(0);
    const list = await run(['list']);
    expect(list.code).toBe(0);
    expect(JSON.parse(list.out)).toMatchObject({ ok: true, schedules: [{ id: 'sch1', name: '야간 시험', days: ['mon'] }] });
    const gone = await run(['remove', '-Id', 'nope']);
    expect(gone.code).toBe(1);
    expect(JSON.parse(gone.out)).toMatchObject({ ok: false, error: 'not-found', message: '그 예약이 없습니다.' });
    expect(calls.map((c) => c[0])).toEqual(['add', 'list', 'remove']);
    expect(calls[0]![1]).toEqual({ name: 'n', prompt: 'x', at: '2026-12-08 15:00' });
  }, 40_000);

  it('outside an AI Explorer tab: exit 3, nothing written', async () => {
    const r = await run(['list'], {});
    expect(r.code).toBe(3);
    expect(JSON.parse(r.out)).toMatchObject({ ok: false, error: 'no-tab' });
    expect(existsSync(reqDir)).toBe(false);
  }, 40_000);

  it('a tab opened before the update (wrong nonce): refused, nothing done', async () => {
    const { calls } = app();
    const r = await run(['list'], { id: 'tab-a', nonce: 'old' });
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ ok: false, error: 'bad-token' });
    expect(calls).toEqual([]);
  }, 40_000);

  it('no answer: exit 2 and the request is taken back', async () => {
    const r = await run(['list', '-TimeoutSec', '1'], { id: 'tab-a', nonce: 'n-a', dir: root });
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out)).toMatchObject({ ok: false, error: 'timeout' });
    expect(readdirSync(root).filter((n) => n.endsWith('.req.json') || n.endsWith('.tmp'))).toEqual([]);
  }, 40_000);

  it('bad input is refused before anything is sent', async () => {
    const { calls } = app();
    const cp949 = join(root, 'cp949.txt');
    writeFileSync(cp949, Buffer.from([0xbe, 0xdf, 0xb0, 0xa3])); // "야간" in CP949: not UTF-8
    const bad = await run(['add', '-Name', 'n', '-Daily', '22:03', '-PromptFile', cp949]);
    expect(bad.code).toBe(1);
    expect(JSON.parse(bad.out)).toMatchObject({ ok: false, error: 'bad-request' });
    expect((await run(['drop'])).code).toBe(1);
    expect((await run(['add', '-Name', 'n', '-Daily', '22:03', '-At', '2026-12-08 15:00', '-PromptFile', cp949])).code).toBe(1);
    expect((await run(['enable'])).code).toBe(1);
    expect(calls).toEqual([]);
  }, 60_000);

  it('the script stays ASCII (PowerShell 5.1 reads a BOM-less file in the system code page)', () => {
    expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(readFileSync(SCRIPT, 'utf8'))).toBe(true);
  });
});
