/**
 * resources/aie-signal/aie-signal.c, built by scripts/build-aie-signal.mjs:
 * the program the CLIs start for each signal. The test builds it when it is
 * not there, then runs the real exe against a real named pipe.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSignalLine, randomPipeName } from './signalHub.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const exe = join(root, 'resources', 'bin', 'aie-signal.exe');
const win = process.platform === 'win32';

let dir: string;
let server: Server | null = null;
let pipe = '';
let received: string[] = [];

beforeAll(async () => {
  if (!win) return;
  // Always: the script does nothing when the exe is newer than its source, and
  // a stale exe must not pass the tests of the source beside it.
  const r = spawnSync(process.execPath, [join(root, 'scripts', 'build-aie-signal.mjs')], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`aie-signal.exe build failed:\n${r.stdout}\n${r.stderr}`);
  if (!existsSync(exe)) throw new Error('aie-signal.exe was not built');
  dir = mkdtempSync(join(tmpdir(), 'ai-explorer-aiesig-'));
  pipe = randomPipeName();
  server = createServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => { buf += d; });
    sock.on('end', () => { received.push(buf); });
  });
  await new Promise<void>((resolveListen) => server!.listen(pipe, resolveListen));
}, 120_000);

afterAll(() => {
  server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

interface Ran { code: number | null; stdout: string; ms: number }

/** Runs the exe; resolves once it ended (the server keeps answering meanwhile). */
function run(args: string[], opts: { stdin?: string; env?: Record<string, string | undefined> } = {}): Promise<Ran> {
  return new Promise((resolveRun, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, AIE_SIGNAL_PIPE: pipe, AIE_TAB_ID: 'sess-1-1', ...opts.env };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    const t0 = Date.now();
    const p = spawn(exe, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    p.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
    p.once('error', reject);
    p.once('close', (code) => resolveRun({ code, stdout, ms: Date.now() - t0 }));
    p.stdin.end(opts.stdin ?? '');
  });
}

/** The line the server got from the run that just ended. */
async function lastLine(): Promise<Record<string, unknown>> {
  for (let i = 0; i < 40 && received.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
  const raw = received.pop() ?? '';
  received = [];
  expect(raw.endsWith('\n'), 'one line, newline-terminated').toBe(true);
  expect(raw.trimEnd().includes('\n'), 'a single line').toBe(false);
  return JSON.parse(raw) as Record<string, unknown>;
}

describe.skipIf(!win)('aie-signal.exe', () => {
  it('claude: the hook\'s JSON from stdin becomes one line with tab, cli, event, time and data', async () => {
    received = [];
    const before = Date.now();
    const r = await run(['claude', 'Stop'], {
      stdin: '{\r\n  "session_id": "u-1",\r\n  "background_tasks": [{"type":"shell","status":"running"}],\r\n  "text": "한글 \\"q\\" \\\\ end"\r\n}\r\n',
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('');
    const j = await lastLine();
    expect(j).toMatchObject({
      tab: 'sess-1-1', cli: 'claude', ev: 'Stop',
      data: { session_id: 'u-1', background_tasks: [{ type: 'shell', status: 'running' }], text: '한글 "q" \\ end' },
    });
    expect(j['t'] as number).toBeGreaterThanOrEqual(before - 1000);
    expect(j['t'] as number).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('the line is what SignalHub reads', async () => {
    received = [];
    await run(['agy', 'title'], { stdin: '{"agent_state":"working","task_count":2}' });
    const raw = JSON.stringify(await lastLine());
    expect(parseSignalLine(raw)).toMatchObject({ tab: 'sess-1-1', cli: 'agy', ev: 'title', data: { agent_state: 'working', task_count: 2 } });
  });

  it('codex: the last argument is the payload (Korean intact); stdin is not read', async () => {
    received = [];
    const payload = JSON.stringify({ type: 'agent-turn-complete', 'thread-id': 'abc', 'last-assistant-message': '안녕 "하세요"\n두 줄' });
    const r = await run(['codex', 'notify', payload]);
    expect(r.code).toBe(0);
    const j = await lastLine();
    expect(j).toMatchObject({ cli: 'codex', ev: 'notify', data: { 'thread-id': 'abc', 'last-assistant-message': '안녕 "하세요"\n두 줄' } });
  });

  it('data that is not a JSON object is sent as a string, an empty stdin as null', async () => {
    received = [];
    await run(['claude', 'X'], { stdin: 'plain "text"' });
    expect((await lastLine())['data']).toBe('plain "text"');
    await run(['claude', 'X'], { stdin: '' });
    expect((await lastLine())['data']).toBeNull();
  });

  it('exits 0 and quickly with nothing listening, no pipe, no tab, or too few arguments', async () => {
    received = [];
    const gone = await run(['claude', 'Stop'], { stdin: '{}', env: { AIE_SIGNAL_PIPE: `${pipe}-nobody` } });
    expect(gone.code).toBe(0);
    expect(gone.ms).toBeLessThan(1000);
    expect((await run(['claude', 'Stop'], { stdin: '{}', env: { AIE_SIGNAL_PIPE: undefined } })).code).toBe(0);
    expect((await run(['claude', 'Stop'], { stdin: '{}', env: { AIE_TAB_ID: undefined } })).code).toBe(0);
    expect((await run([])).code).toBe(0);
    expect((await run(['claude'])).code).toBe(0);
    await new Promise((r) => setTimeout(r, 100));
    expect(received).toEqual([]);
  });

  it('agy title prints nothing without a chain', async () => {
    const r = await run(['agy', 'title'], { stdin: '{"agent_state":"idle"}' });
    expect(r.stdout).toBe('');
    expect(r.code).toBe(0);
    await lastLine();
  });

  it('agy title with a chain: the user\'s command gets the same stdin, its stdout is ours', async () => {
    received = [];
    const script = join(dir, 'title.js');
    writeFileSync(script, 'let b="";process.stdin.on("data",d=>b+=d);process.stdin.on("end",()=>process.stdout.write("T:"+b.length+":"+process.argv.slice(2).join("|")))');
    const chain = JSON.stringify([process.execPath, script, 'a b', 'c"d']);
    const r = await run(['agy', 'title'], { stdin: '{"x":1}', env: { AIE_SIGNAL_CHAIN: chain } });
    expect(r.stdout).toBe('T:7:a b|c"d');
    expect(r.code).toBe(0);
    await lastLine();
    // a command line (a JSON string) goes through cmd.exe
    const viaCmd = await run(['agy', 'title'], { stdin: '{"x":1}', env: { AIE_SIGNAL_CHAIN: JSON.stringify('echo hello title') } });
    expect(viaCmd.stdout.trim()).toBe('hello title');
    await lastLine();
  });

  it('codex notify with a chain: the user\'s command gets the arguments and the same payload last', async () => {
    received = [];
    const out = join(dir, 'arg-out.txt');
    const script = join(dir, 'notify.js');
    writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(out)}, process.argv.slice(2).join("|"))`);
    const payload = '{"type":"agent-turn-complete","k":"한글 v"}';
    const r = await run(['codex', 'notify', payload], { env: { AIE_SIGNAL_CHAIN: JSON.stringify([process.execPath, script, 'pre']) } });
    expect(r.code).toBe(0);
    await lastLine();
    for (let i = 0; i < 40 && !existsSync(out); i++) await new Promise((res) => setTimeout(res, 50));
    expect(readFileSync(out, 'utf8')).toBe(`pre|${payload}`);
  });

  it('codex notify never goes through cmd.exe: the answer text could run as a command', async () => {
    const mark = join(dir, 'injected.txt');
    const ran = join(dir, 'bat-ran.txt');
    const bat = join(dir, 'user notify.cmd');
    writeFileSync(bat, `@echo off\r\necho ran> "${ran}"\r\n`);
    const payload = `{"last-assistant-message":"x \\" & echo hi> \\"${mark.replace(/\\/g, '/')}\\" & rem "}`;
    for (const chain of [[bat], [`${bat}. `], ['cmd', '/c', bat], [process.env['ComSpec'] ?? 'cmd.exe', '/c', bat]]) {
      received = [];
      const r = await run(['codex', 'notify', payload], { env: { AIE_SIGNAL_CHAIN: JSON.stringify(chain) } });
      expect(r.code).toBe(0);
      await lastLine(); // our own signal still goes out
      expect(existsSync(mark), chain.join(' ')).toBe(false);
      expect(existsSync(ran), chain.join(' ')).toBe(false);
    }
    // One command line is cmd.exe's by definition; codex never gives one.
    await run(['codex', 'notify', payload], { env: { AIE_SIGNAL_CHAIN: JSON.stringify(`"${bat}"`) } });
    expect(existsSync(mark)).toBe(false);
    expect(existsSync(ran)).toBe(false);
  });

  it('a chain that cannot run, or is not valid, changes nothing', async () => {
    for (const chain of [JSON.stringify(['no-such-command-xyz']), 'not json', '[1,2]', '[]', '"']) {
      const r = await run(['agy', 'title'], { stdin: '{}', env: { AIE_SIGNAL_CHAIN: chain } });
      expect(r.code, chain).toBe(0);
      expect(r.stdout, chain).toBe('');
      received = [];
    }
  });

  it('is small and quick to start', async () => {
    const times: number[] = [];
    for (let i = 0; i < 5; i++) times.push((await run(['claude', 'Stop'], { stdin: '{}' })).ms);
    times.sort((a, b) => a - b);
    expect(times[2]!).toBeLessThan(500);
  });
});
