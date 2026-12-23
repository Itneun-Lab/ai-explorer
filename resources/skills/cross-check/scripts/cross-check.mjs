#!/usr/bin/env node
// cross-check: ask codex and Gemini (agy) for read-only second opinions.
//   node cross-check.mjs quota
//   node cross-check.mjs run --mode review|plan|stuck --brief <file> [--cwd <dir>] [--base <ref>]
//                            [--only codex|gemini] [--confirmed] [--timeout <s>]
// Prints one JSON object on stdout. Exit: 0 done (>=1 reviewer answered), 1 all failed,
// 2 bad input / nothing to review, 3 quota low (ask the user, then rerun with --only or --confirmed),
// 4 no requested reviewer can run (CLI not installed or codex logged out: tell the user the fix).
// A reviewer that cannot run is skipped and listed in `unavailable` with the fix for the user.
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, closeSync,
  readdirSync, rmSync, statSync, writeFileSync, createWriteStream,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseAgyUsage, latestRateLimits, codexLeft, lowReasons, buildPrompt,
  codexArgs, agyArgs, cmdLine, parseCliArgs, staleRunDirs,
  hasEndMarker, stripEndMarker, agyContinueArgs, CLI, cliProblem, tailLines, recentlyOk, decodeLog, reviewersFor, claudeArgs, needsCmdShell, mergeConfig, selfCheck, pickExecutable, DEFAULT_CONFIG,
} from './lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const isWin = process.platform === 'win32';
const RUNS = join(tmpdir(), 'cross-check');
const MAX_DIFF_BYTES = 2 * 1024 * 1024;
/** Reviewers that passed the install/login check, and when: { codex: { okAt } }. */
const CLI_STATE = join(RUNS, 'cli-state.json');
/** Claude reviewers run here, one fixed folder: ~/.claude.json gets a single
 *  project entry instead of one per run. */
const CLAUDE_CWD = join(RUNS, 'claude-cwd');
function out(obj, code) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
  process.exit(code);
}

/** Built-in defaults with config.json (if present and valid) on top. */
function loadConfig() {
  let user = {};
  try { user = JSON.parse(readFileSync(join(HERE, '..', 'config.json'), 'utf8')); } catch { /* defaults */ }
  return mergeConfig(DEFAULT_CONFIG, user);
}

/** Full path of a command that can be started (npm .cmd shim or .exe), or null. */
const resolved = new Map();
function resolveCommand(command) {
  if (!resolved.has(command)) {
    // $PATH: keeps where.exe out of the current folder: a codex.cmd sitting in
    // the reviewed repository must never be the one that runs.
    const r = spawnSync(isWin ? 'where' : 'which', [isWin ? '$PATH:' + command : command], { encoding: 'utf8', windowsHide: true });
    resolved.set(command, r.status === 0 ? (isWin ? pickExecutable(r.stdout) : r.stdout.split('\n')[0].trim() || null) : null);
  }
  return resolved.get(command);
}

/** spawn() for a resolved command: .cmd/.bat through cmd.exe, anything else directly. */
function spawnCommand(command, args, opts) {
  const path = resolveCommand(command) ?? command;
  return isWin && needsCmdShell(path)
    ? spawn('cmd.exe', ['/d', '/s', '/c', `"${cmdLine(path, args)}"`], { ...opts, windowsVerbatimArguments: true })
    : spawn(path, args, opts);
}

function spawnCommandSync(command, args, opts) {
  const path = resolveCommand(command) ?? command;
  return isWin && needsCmdShell(path)
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', `"${cmdLine(path, args)}"`], { ...opts, windowsVerbatimArguments: true })
    : spawnSync(path, args, opts);
}

/** Last `bytes` of a file, as a Buffer. */
function readTail(file, bytes) {
  const size = statSync(file).size;
  const fd = openSync(file, 'r');
  try {
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf;
  } finally { closeSync(fd); }
}

function codexQuota() {
  const sessions = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
  if (!existsSync(sessions)) return { fiveHourLeft: null, weeklyLeft: null, note: 'no codex sessions folder' };
  const files = readdirSync(sessions, { recursive: true })
    .filter((f) => String(f).endsWith('.jsonl'))
    .map((f) => { const p = join(sessions, String(f)); return { p, m: statSync(p).mtimeMs }; })
    .sort((a, b) => b.m - a.m)
    .slice(0, 10);
  for (const { p, m } of files) {
    const rl = latestRateLimits(readTail(p, 512 * 1024).toString('utf8').split('\n'));
    if (rl) return { ...codexLeft(rl, Date.now()), seenAt: new Date(m).toISOString(), plan: rl.plan_type ?? null };
  }
  return { fiveHourLeft: null, weeklyLeft: null, note: 'no rate limit snapshot in recent codex sessions' };
}

function geminiQuota() {
  const r = spawnCommandSync('agy', ['usage'], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  if (r.error || r.status !== 0) return { fiveHourLeft: null, weeklyLeft: null, note: `agy usage failed: ${r.error?.message ?? r.stderr?.trim() ?? r.status}` };
  return parseAgyUsage(r.stdout);
}

function onPath(command) {
  return resolveCommand(command) !== null;
}

/** `codex login status` (spends no quota). status null when it hung. */
function codexLogin() {
  const r = spawnCommandSync('codex', ['login', 'status'], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
  return { status: r.error ? null : r.status, text: `${r.stdout ?? ''}\n${r.stderr ?? ''}` };
}

/** Reviewers that cannot run, each with the problem and the fix for the user.
 *  A reviewer that passed within `maxAgeMs` is skipped unless `force`; a
 *  reviewer run that fails later forces a fresh check (see main). */
function checkClis(reviewers, { maxAgeMs = 0, force = false } = {}) {
  let state = {};
  try { state = JSON.parse(readFileSync(CLI_STATE, 'utf8')); } catch { /* none yet */ }
  const now = Date.now();
  const problems = [];
  for (const name of reviewers) {
    if (!force && recentlyOk(state[name], now, maxAgeMs)) continue;
    const found = onPath(CLI[name].command);
    const problem = cliProblem(name, { found, login: found && name === 'codex' ? codexLogin() : undefined });
    if (problem) { problems.push(problem); delete state[name]; } else state[name] = { okAt: now };
  }
  try { mkdirSync(RUNS, { recursive: true }); writeFileSync(CLI_STATE, JSON.stringify(state, null, 2)); } catch { /* best effort */ }
  return problems;
}

const TELL_USER = 'Tell the user which reviewer could not run, why (problem) and how to fix it (fix). Do not install or log in yourself.';

function quota(reviewers) {
  const q = {};
  // Claude's usage is not read (no local snapshot): unknown, so never "low".
  if (reviewers.includes('claude')) q.claude = { fiveHourLeft: null, weeklyLeft: null, note: 'not checked' };
  if (reviewers.includes('codex')) q.codex = codexQuota();
  if (reviewers.includes('gemini')) q.gemini = geminiQuota();
  return q;
}

function git(cwd, args) {
  return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
}

/** Writes diff.patch for review mode. Returns its path, or null outside a git repo. */
function writeDiff(cwd, base, runDir) {
  if (git(cwd, ['rev-parse', '--is-inside-work-tree']).stdout?.trim() !== 'true') return null;
  // A repository with no commit yet has no HEAD: compare with the empty tree.
  if (base === 'HEAD' && git(cwd, ['rev-parse', '--verify', '-q', 'HEAD']).status !== 0) {
    base = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
  }
  const d = git(cwd, ['diff', base]);
  if (d.status !== 0) out({ status: 'error', error: `git diff ${base} failed: ${d.stderr.trim()}` }, 2);
  const untracked = git(cwd, ['ls-files', '--others', '--exclude-standard']).stdout.trim();
  if (!d.stdout.trim() && !untracked) {
    out({ status: 'nothing-to-review', error: `no changes against ${base} and no untracked files; pass --base <ref> to review commits` }, 2);
  }
  let text = d.stdout;
  if (Buffer.byteLength(text) > MAX_DIFF_BYTES) {
    text = `${text.slice(0, MAX_DIFF_BYTES)}\n\n[diff cut at 2 MB; read the remaining files directly]\n`;
  }
  if (untracked) text += `\n# Untracked files (new, not in the diff above):\n${untracked.split('\n').map((f) => `#   ${f}`).join('\n')}\n`;
  const p = join(runDir, 'diff.patch');
  writeFileSync(p, text, 'utf8');
  return p;
}

function killTree(child) {
  if (!child.pid) return;
  if (isWin) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else child.kill('SIGKILL');
}

/** Start a child, feed stdin, copy stdout to a file (or the log) and stderr to
 *  the log; resolves when it ends or is killed at the deadline. */
function runChild({ command, args, cwd, stdinText, stdoutFile, log, deadline }) {
  return new Promise((done) => {
    // A reviewer started from inside a Claude Code session must not look nested.
    const env = { ...process.env };
    delete env.CLAUDECODE;
    const stdio = [stdinText == null ? 'ignore' : 'pipe', 'pipe', 'pipe'];
    const child = spawnCommand(command, args, { cwd, env, stdio, windowsHide: true });
    if (stdinText != null) child.stdin.end(stdinText);
    const sink = stdoutFile ? createWriteStream(stdoutFile) : null;
    child.stdout.pipe(sink ?? log, { end: false });
    child.stderr.pipe(log, { end: false });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, Math.max(0, deadline - Date.now()));
    let settled = false;
    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (sink) sink.end(() => done({ code, timedOut, error }));
      else setTimeout(() => done({ code, timedOut, error }), 100);
    };
    child.on('error', (e) => finish(-1, e.message));
    child.on('close', (code) => finish(code));
  });
}

const readText = (p) => (existsSync(p) ? readFileSync(p, 'utf8').trim() : '');

/** Run one reviewer; resolves to its result record. */
async function runReviewer(name, { cfg, cwd, runDir, instruction, timeoutSec }) {
  const started = Date.now();
  const deadline = started + timeoutSec * 1000;
  const outFile = join(runDir, `${name}.md`);
  const logFile = join(runDir, `${name}.log`);
  const log = createWriteStream(logFile);
  let r;
  let text;
  let nudged = false;
  if (name === 'claude') {
    mkdirSync(CLAUDE_CWD, { recursive: true });
    r = await runChild({
      command: 'claude', args: claudeArgs({ model: cfg.model, effort: cfg.effort ?? 'high', instruction, repo: cwd, runDir }),
      cwd: CLAUDE_CWD, stdoutFile: outFile, log, deadline,
    });
    text = readText(outFile);
  } else if (name === 'codex') {
    r = await runChild({
      command: 'codex', args: codexArgs({ model: cfg.model, effort: cfg.effort, cwd, outFile }),
      cwd, stdinText: `${instruction}\n`, log, deadline,
    });
    text = readText(outFile);
  } else {
    // cwd = run folder, not the repo: see agyArgs.
    const firstFile = join(runDir, 'gemini-first.md');
    r = await runChild({
      command: 'agy', args: agyArgs({ model: cfg.model, instruction, timeoutSec: Math.max(60, timeoutSec - 30), repo: cwd }),
      cwd: runDir, stdoutFile: firstFile, log, deadline,
    });
    text = readText(firstFile);
    const left = Math.floor((deadline - Date.now()) / 1000);
    // Ended its turn with a progress note: ask once, in the same conversation, for the answer.
    if (!r.timedOut && r.code === 0 && !hasEndMarker(text) && left >= 90) {
      nudged = true;
      const nudgeFile = join(runDir, 'gemini-nudge.md');
      r = await runChild({
        command: 'agy', args: agyContinueArgs({ model: cfg.model, repo: cwd, timeoutSec: left - 30 }),
        cwd: runDir, stdoutFile: nudgeFile, log, deadline,
      });
      const more = readText(nudgeFile);
      if (more) text = more;
    }
  }
  await new Promise((res) => log.end(res));
  let detail = '';
  try { detail = tailLines(decodeLog(readTail(logFile, 4096)), 5); } catch { /* no log */ }
  // claude and agy write stdout to the answer file; a failed run may have put
  // its error message there instead of in the log.
  if (!detail && text) detail = tailLines(text, 5);
  const complete = hasEndMarker(text);
  const ok = !r.timedOut && r.code === 0 && text.length > 0;
  if (ok) writeFileSync(outFile, `${stripEndMarker(text)}\n`, 'utf8');
  return {
    reviewer: name,
    model: cfg.effort ? `${cfg.model} (${cfg.effort})` : cfg.model,
    ok,
    complete,
    ...(nudged ? { nudged } : {}),
    seconds: Math.round((Date.now() - started) / 1000),
    output: ok ? outFile : null,
    log: logFile,
    ...(ok ? {} : {
      error: r.timedOut ? `timed out after ${timeoutSec}s` : (r.error ?? `exit code ${r.code}${text ? '' : ', empty answer'}`),
      ...(detail ? { detail } : {}),
    }),
    ...(ok && !complete ? { warning: 'no END-OF-ANSWER line: may be a progress note, not a full answer' } : {}),
  };
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function pruneRuns() {
  if (!existsSync(RUNS)) return;
  const dirs = readdirSync(RUNS, { withFileTypes: true }).filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, mtimeMs: statSync(join(RUNS, e.name)).mtimeMs }));
  for (const name of staleRunDirs(dirs, Date.now(), 7)) {
    try { rmSync(join(RUNS, name), { recursive: true, force: true }); } catch { /* in use */ }
  }
}

async function main() {
  let opts;
  try { opts = parseCliArgs(process.argv.slice(2)); } catch (e) { out({ status: 'error', error: e.message }, 2); }
  const config = loadConfig();
  const notSelf = selfCheck(opts, process.env);
  if (notSelf) out({ status: 'error', error: notSelf }, 2);

  if (opts.command === 'quota') {
    const wanted = reviewersFor(opts.self, config);
    const unavailable = checkClis(wanted, { force: true });
    const q = quota(wanted.filter((r) => !unavailable.some((u) => u.reviewer === r)));
    out({ status: 'quota', quota: q, low: lowReasons(q, config.lowQuota), ...(unavailable.length ? { unavailable } : {}) }, 0);
  }

  const cwd = resolve(opts.cwd ?? process.cwd());
  const brief = resolve(opts.brief);
  if (!existsSync(cwd)) out({ status: 'error', error: `--cwd not found: ${cwd}` }, 2);
  if (!existsSync(brief)) out({ status: 'error', error: `--brief not found: ${brief}` }, 2);

  const cliCheckMs = (config.cliCheckHours ?? 24) * 3_600_000;
  const wanted = opts.reviewers ?? reviewersFor(opts.self, config);
  const unavailable = checkClis(wanted, { maxAgeMs: cliCheckMs });
  const reviewers = wanted.filter((r) => !unavailable.some((u) => u.reviewer === r));
  const missing = unavailable.length ? { unavailable } : {};
  if (reviewers.length === 0) out({ status: 'cli-missing', unavailable, next: TELL_USER }, 4);

  const q = quota(reviewers);
  const low = lowReasons(q, config.lowQuota);
  if (low.length > 0 && !opts.confirmed) {
    out({
      status: 'quota-low', quota: q, low, ...missing,
      next: (reviewers.length > 1
        ? `Ask the user: all of ${reviewers.join(', ')} anyway (--confirmed), only the ones with quota (--only <name>[,<name>]), or skip.`
        : `Ask the user: run ${reviewers[0]} anyway (--confirmed) or skip.`)
        + (unavailable.length ? ` Also: ${TELL_USER}` : ''),
    }, 3);
  }

  pruneRuns();
  // A new folder per run, even when two runs start in the same second.
  mkdirSync(RUNS, { recursive: true });
  const base = join(RUNS, `${stamp()}-${opts.mode}`);
  let runDir = base;
  for (let n = 2; ; n++) {
    try { mkdirSync(runDir); break; } catch (e) { if (e.code !== 'EEXIST' || n > 99) throw e; runDir = `${base}-${n}`; }
  }
  const briefPath = join(runDir, 'brief.md');
  copyFileSync(brief, briefPath);
  const diffPath = opts.mode === 'review' ? writeDiff(cwd, opts.base ?? 'HEAD', runDir) : null;
  const timeoutSec = opts.timeout > 0 ? opts.timeout : config.timeoutSeconds;

  const results = await Promise.all(reviewers.map((name) => {
    const promptPath = join(runDir, `prompt-${name}.md`);
    writeFileSync(promptPath, buildPrompt(opts.mode, { reviewer: name, self: opts.self, cwd, briefPath, diffPath }), 'utf8');
    const instruction = `Read the instructions in ${promptPath} and follow them exactly.`;
    const cfg = config.modes[opts.mode][name];
    return runReviewer(name, { cfg, cwd, runDir, instruction, timeoutSec });
  }));
  // A reviewer skipped by the remembered check may have been removed or logged
  // out since: check the failed ones again so the user gets the real reason.
  const failed = results.filter((r) => !r.ok && !r.error?.startsWith('timed out')).map((r) => r.reviewer);
  if (failed.length) unavailable.push(...checkClis(failed, { force: true }));
  out({
    status: 'done', mode: opts.mode, self: opts.self, runDir, cwd,
    ...(diffPath ? {} : opts.mode === 'review' ? { warning: 'not a git repository: reviewers saw no diff, only the briefing' } : {}),
    quota: q, results,
    ...(unavailable.length ? { unavailable, next: TELL_USER } : {}),
  }, results.some((r) => r.ok) ? 0 : 1);
}

main().catch((e) => out({ status: 'error', error: e?.stack ?? String(e) }, 1));
