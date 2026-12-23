// node --test scripts/lib.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAgyUsage, latestRateLimits, codexLeft, lowReasons, buildPrompt,
  codexArgs, agyArgs, cmdLine, parseCliArgs, staleRunDirs,
  hasEndMarker, stripEndMarker, agyContinueArgs, NUDGE, cliProblem, tailLines, recentlyOk, decodeLog,
  reviewersFor, claudeArgs, needsCmdShell, mergeConfig, selfCheck, pickExecutable, DEFAULT_CONFIG,
} from './lib.mjs';

test('reviewersFor: the working CLI asks the others; config can narrow it', () => {
  assert.deepEqual(reviewersFor('claude', {}), ['codex', 'gemini']);
  assert.deepEqual(reviewersFor('codex', {}), ['claude', 'gemini']);
  assert.deepEqual(reviewersFor('agy', {}), ['claude', 'codex']);
  assert.deepEqual(reviewersFor('opencode', {}), ['claude', 'codex', 'gemini']);
  assert.deepEqual(reviewersFor('opencode', { reviewers: { opencode: ['codex'] } }), ['codex']);
  // A config can never make a CLI review its own work.
  assert.deepEqual(reviewersFor('codex', { reviewers: { codex: ['codex', 'claude'] } }), ['claude']);
  assert.throws(() => reviewersFor('cursor', {}), /--self/);
});

test('claudeArgs: only the file tools exist, no settings/hooks/MCP, never asks, no saved session', () => {
  const a = claudeArgs({ model: 'opus', effort: 'high', instruction: 'Read X', repo: 'D:\\repo', runDir: 'C:\\t\\run' });
  assert.deepEqual(a.slice(0, 2), ['-p', 'Read X']);
  const opt = (k) => a[a.indexOf(k) + 1];
  // --allowedTools is only a permission rule; --tools decides which tools exist.
  assert.equal(opt('--tools'), 'Read,Grep,Glob');
  assert.ok(!a.includes('--allowedTools'));
  assert.ok(a.includes('--restricted'));
  assert.ok(a.includes('--strict-mcp-config'));
  assert.equal(opt('--permission-mode'), 'dontAsk');
  assert.equal(opt('--model'), 'opus');
  assert.equal(opt('--effort'), 'high');
  assert.ok(a.includes('--no-session-persistence'));
  assert.deepEqual(a.filter((_, i) => a[i - 1] === '--add-dir'), ['D:\\repo', 'C:\\t\\run']);
});

test('needsCmdShell: only .cmd/.bat shims go through cmd.exe', () => {
  assert.equal(needsCmdShell('C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd'), true);
  assert.equal(needsCmdShell('C:\\x\\run.BAT'), true);
  assert.equal(needsCmdShell('C:\\Users\\u\\.local\\bin\\claude.exe'), false);
  assert.equal(needsCmdShell(null), false);
});

test('pickExecutable: `where codex` lists the extensionless npm script first', () => {
  const lines = ['C:\\Users\\u\\AppData\\Roaming\\npm\\codex', 'C:\\Users\\u\\AppData\\Roaming\\npm\\codex.cmd'];
  assert.equal(pickExecutable(lines.join('\r\n')), lines[1]);
  assert.equal(pickExecutable('C:\\a\\agy.exe\r\n'), 'C:\\a\\agy.exe');
  assert.equal(pickExecutable('C:\\a\\codex\n'), null);
  assert.equal(pickExecutable(''), null);
});

test('DEFAULT_CONFIG has a model for every reviewer in every mode', () => {
  for (const mode of ['review', 'plan', 'stuck']) {
    for (const r of ['claude', 'codex', 'gemini']) assert.ok(DEFAULT_CONFIG.modes[mode][r]?.model, `${mode}.${r}`);
  }
});

test('mergeConfig: an older config.json keeps working with new defaults', () => {
  const defaults = {
    timeoutSeconds: 600,
    modes: { plan: { claude: { model: 'opus', effort: 'high' }, codex: { model: 'a', effort: 'high' } } },
    reviewers: { codex: ['claude', 'gemini'] },
  };
  const old = { timeoutSeconds: 300, modes: { plan: { codex: { model: 'b' } } } };
  const m = mergeConfig(defaults, old);
  assert.equal(m.timeoutSeconds, 300);
  assert.deepEqual(m.modes.plan.codex, { model: 'b', effort: 'high' });
  assert.deepEqual(m.modes.plan.claude, { model: 'opus', effort: 'high' });
  // Lists are replaced, not merged: a user who narrows reviewers gets exactly that.
  assert.deepEqual(mergeConfig(defaults, { reviewers: { codex: ['gemini'] } }).reviewers.codex, ['gemini']);
  assert.equal(defaults.timeoutSeconds, 600); // defaults untouched
});

test('selfCheck: the Claude copy refuses to run outside Claude Code', () => {
  assert.equal(selfCheck({ self: 'claude', selfGiven: true }, { CLAUDECODE: '1' }), null);
  assert.match(selfCheck({ self: 'claude', selfGiven: true }, {}), /--self/);
  // No --self at all (a person running it by hand) is not checked.
  assert.equal(selfCheck({ self: 'claude', selfGiven: false }, {}), null);
  assert.equal(selfCheck({ self: 'codex', selfGiven: true }, {}), null);
});

test('parseCliArgs: --self picks the working CLI; it cannot be asked to review itself', () => {
  const r = parseCliArgs(['run', '--mode', 'plan', '--brief', 'b.md', '--self', 'codex']);
  assert.equal(r.self, 'codex');
  assert.equal(r.selfGiven, true);
  assert.equal(parseCliArgs(['run', '--mode', 'plan', '--brief', 'b.md']).selfGiven, false);
  assert.equal(r.reviewers, null); // decided later from config
  assert.equal(parseCliArgs(['run', '--mode', 'plan', '--brief', 'b.md']).self, 'claude');
  assert.deepEqual(parseCliArgs(['run', '--mode', 'plan', '--brief', 'b.md', '--self', 'agy', '--only', 'claude']).reviewers, ['claude']);
  assert.throws(() => parseCliArgs(['run', '--mode', 'plan', '--brief', 'b', '--self', 'agy', '--only', 'gemini']), /itself/);
  // opencode has three reviewers: two of them can be picked when one is low on quota.
  assert.deepEqual(parseCliArgs(['run', '--mode', 'plan', '--brief', 'b', '--self', 'opencode', '--only', 'claude, codex,claude']).reviewers, ['claude', 'codex']);
  assert.throws(() => parseCliArgs(['run', '--mode', 'plan', '--brief', 'b', '--self', 'codex', '--only', 'claude,codex']), /itself/);
  assert.throws(() => parseCliArgs(['run', '--mode', 'plan', '--brief', 'b', '--self', 'x']), /--self/);
});

test('claude as a reviewer: prompt rules and install hint', () => {
  const p = buildPrompt('review', { reviewer: 'claude', cwd: '.', briefPath: 'b.md', diffPath: 'd.patch' });
  assert.match(p, /Read, Grep and Glob/);
  assert.match(cliProblem('claude', { found: false }).fix, /@anthropic-ai\/claude-code/);
});

test('cliProblem: a missing CLI or a logged-out codex, with the fix to tell the user', () => {
  assert.equal(cliProblem('codex', { found: true, login: { status: 0, text: 'Logged in using ChatGPT' } }), null);
  assert.equal(cliProblem('gemini', { found: true }), null);
  const codex = cliProblem('codex', { found: false });
  assert.equal(codex.reviewer, 'codex');
  assert.match(codex.problem, /설치되어 있지 않음/);
  assert.match(codex.fix, /npm install -g @openai\/codex/);
  const gemini = cliProblem('gemini', { found: false });
  assert.match(gemini.problem, /agy/);
  assert.match(gemini.fix, /antigravity\.google\/cli\/install\.ps1/);
  assert.match(cliProblem('codex', { found: true, login: { status: 1, text: 'Not logged in' } }).problem, /로그인되어 있지 않음/);
  assert.match(cliProblem('codex', { found: true, login: { status: 1, text: 'Error: spawn EFTYPE' } }).problem, /EFTYPE/);
  // A login check that hung (status null) proves nothing: still try the reviewer.
  assert.equal(cliProblem('codex', { found: true, login: { status: null, text: '' } }), null);
});

test('recentlyOk: a reviewer that passed the check lately is not checked again', () => {
  const now = 1_800_000_000_000;
  const hour = 3_600_000;
  assert.equal(recentlyOk({ okAt: now - 2 * hour }, now, 24 * hour), true);
  assert.equal(recentlyOk({ okAt: now - 25 * hour }, now, 24 * hour), false);
  assert.equal(recentlyOk(undefined, now, 24 * hour), false);
  assert.equal(recentlyOk({ okAt: 'x' }, now, 24 * hour), false);
  // A clock set back (okAt in the future) is not trusted.
  assert.equal(recentlyOk({ okAt: now + hour }, now, 24 * hour), false);
});

test('decodeLog: UTF-8 lines as they are, cmd.exe lines in the Korean code page (CP949) too', () => {
  const buf = Buffer.concat([
    Buffer.from('codex: 오류\n'),
    Buffer.from([0x27, 0x63, 0x27, 0xC7, 0xD1, 0xB1, 0xDB, 0x0D, 0x0A]), // 'c'한글 in CP949
  ]);
  assert.equal(decodeLog(buf), "codex: 오류\n'c'한글\r\n");
});

test('tailLines keeps the last non-empty lines', () => {
  assert.equal(tailLines('a\n\nb\r\nc\n  \n', 2), 'b\nc');
  assert.equal(tailLines('', 3), '');
});

test('parseAgyUsage reads the Gemini rows only', () => {
  const text = [
    'Gemini Models\tWeekly Limit Remaining\t98%\t2026-12-08T06:06:21Z',
    'Gemini Models\tFive Hour Limit Remaining\t100%\t2026-12-05T17:58:23Z',
    'Claude and GPT models\tWeekly Limit Remaining\t3%\t1970-01-01T00:00:00Z',
  ].join('\r\n');
  assert.deepEqual(parseAgyUsage(text), { fiveHourLeft: 100, weeklyLeft: 98 });
  assert.deepEqual(parseAgyUsage('error: not signed in'), { fiveHourLeft: null, weeklyLeft: null });
});

test('latestRateLimits takes the last snapshot and skips broken lines', () => {
  const lines = [
    JSON.stringify({ payload: { rate_limits: { primary: { used_percent: 5 } } } }),
    '{broken',
    JSON.stringify({ payload: { info: { rate_limits: { primary: { used_percent: 9 } } } } }),
    JSON.stringify({ payload: { type: 'agent_message' } }),
  ];
  assert.equal(latestRateLimits(lines).primary.used_percent, 9);
  assert.equal(latestRateLimits(['{"x":1}']), null);
});

test('codexLeft: used percent, and a window that already reset counts as unused', () => {
  const now = 1_800_000_000_000;
  const rl = {
    primary: { used_percent: 85, resets_at: now / 1000 + 600 },
    secondary: { used_percent: 40, resets_at: now / 1000 - 1 },
  };
  assert.deepEqual(codexLeft(rl, now), { fiveHourLeft: 15, weeklyLeft: 100 });
  assert.deepEqual(codexLeft(null, now), { fiveHourLeft: null, weeklyLeft: null });
});

test('lowReasons names each reviewer under a threshold; unknown is not low', () => {
  const th = { fiveHourLeftBelow: 20, weeklyLeftBelow: 15 };
  assert.deepEqual(lowReasons({
    codex: { fiveHourLeft: 15, weeklyLeft: 50 },
    gemini: { fiveHourLeft: null, weeklyLeft: 10 },
  }, th), ['codex: 5시간 한도 15% 남음', 'gemini: 주간 한도 10% 남음']);
  assert.deepEqual(lowReasons({ codex: { fiveHourLeft: 20, weeklyLeft: 15 } }, th), []);
});

test('buildPrompt names the CLI that asked, not always Claude', () => {
  assert.match(buildPrompt('review', { reviewer: 'claude', self: 'codex', cwd: '.', briefPath: 'b.md', diffPath: null }), /agent \(Codex\)/);
  assert.match(buildPrompt('review', { reviewer: 'codex', cwd: '.', briefPath: 'b.md', diffPath: null }), /agent \(Claude Code\)/);
});

test('buildPrompt: read-only rules, file paths and the mode task', () => {
  const p = buildPrompt('review', { reviewer: 'codex', cwd: 'D:\\repo', briefPath: 'C:\\t\\brief.md', diffPath: 'C:\\t\\diff.patch' });
  assert.match(p, /read-only/i);
  assert.match(p, /C:\\t\\brief\.md/);
  assert.match(p, /C:\\t\\diff\.patch/);
  assert.match(p, /severity/i);
  const plan = buildPrompt('plan', { reviewer: 'codex', cwd: 'D:\\repo', briefPath: 'b.md', diffPath: null });
  assert.doesNotMatch(plan, /diff\.patch/);
  assert.match(plan, /alternative/i);
  assert.match(buildPrompt('stuck', { reviewer: 'codex', cwd: '.', briefPath: 'b.md', diffPath: null }), /root cause/i);
  assert.throws(() => buildPrompt('other', { reviewer: 'codex', cwd: '.', briefPath: 'b.md' }));
});

test('buildPrompt: Gemini must not run shell commands (a denied one ends its turn with no answer)', () => {
  const g = buildPrompt('review', { reviewer: 'gemini', cwd: '.', briefPath: 'b.md', diffPath: 'd.patch' });
  assert.match(g, /do not run shell or terminal commands/i);
  assert.match(g, /built-in file viewing and search tools/i);
  const c = buildPrompt('review', { reviewer: 'codex', cwd: '.', briefPath: 'b.md', diffPath: 'd.patch' });
  assert.doesNotMatch(c, /do not run shell/i);
  assert.match(c, /read-only shell commands/i);
  assert.throws(() => buildPrompt('review', { reviewer: 'gpt', cwd: '.', briefPath: 'b.md' }));
});

test('answers end with a marker; a reply without it is a progress note, not an answer', () => {
  const p = buildPrompt('plan', { reviewer: 'gemini', cwd: '.', briefPath: 'b.md', diffPath: null });
  assert.match(p, /END-OF-ANSWER/);
  assert.match(p, /not a progress note/i);
  assert.equal(hasEndMarker('1. high - bug\n\nEND-OF-ANSWER\n'), true);
  assert.equal(hasEndMarker('**END-OF-ANSWER**'), true);
  assert.equal(hasEndMarker('잠시 확인하고 있습니다. 끝나면 정리하겠습니다.'), false);
  assert.equal(stripEndMarker('1. a\n\nEND-OF-ANSWER\n'), '1. a');
  assert.deepEqual(
    agyContinueArgs({ model: 'm', repo: 'D:\\repo', timeoutSec: 120 }).slice(0, 2),
    ['-p', NUDGE],
  );
  assert.ok(agyContinueArgs({ model: 'm', repo: 'D:\\repo', timeoutSec: 120 }).includes('--continue'));
});

test('codexArgs and agyArgs', () => {
  assert.deepEqual(
    codexArgs({ model: 'gpt-6.2-sol', effort: 'high', cwd: 'D:\\repo', outFile: 'C:\\t\\codex.md' }),
    ['exec', '-s', 'read-only', '--skip-git-repo-check', '--color', 'never', '-m', 'gpt-6.2-sol',
      '-c', 'model_reasoning_effort=high', '-C', 'D:\\repo', '-o', 'C:\\t\\codex.md', '-'],
  );
  // The repo is only added: agy runs in the run folder, so `agy --continue` in
  // the repo (AI Explorer's tab restore) never picks the reviewer's conversation.
  assert.deepEqual(
    agyArgs({ model: 'gemini-4-neon-high', instruction: 'Read X', timeoutSec: 570, repo: 'D:\\repo' }),
    ['-p', 'Read X', '--add-dir', 'D:\\repo', '--model', 'gemini-4-neon-high', '--mode', 'plan', '--print-timeout', '570s'],
  );
});

test('cmdLine quotes for cmd.exe and refuses characters cmd would mangle', () => {
  assert.equal(cmdLine('codex', ['-C', 'D:\\my repo', '-']), 'codex -C "D:\\my repo" -');
  assert.throws(() => cmdLine('codex', ['-C', 'D:\\100%']), /%/);
  assert.throws(() => cmdLine('codex', ['say "hi"']), /"/);
});

test('parseCliArgs', () => {
  assert.deepEqual(parseCliArgs(['quota']), { command: 'quota', self: 'claude', selfGiven: false });
  assert.deepEqual(parseCliArgs(['quota', '--self', 'agy']), { command: 'quota', self: 'agy', selfGiven: true });
  const r = parseCliArgs(['run', '--mode', 'review', '--brief', 'b.md', '--only', 'codex', '--confirmed', '--base', 'HEAD~2']);
  assert.equal(r.command, 'run');
  assert.equal(r.mode, 'review');
  assert.equal(r.brief, 'b.md');
  assert.deepEqual(r.reviewers, ['codex']);
  assert.equal(r.confirmed, true);
  assert.equal(r.base, 'HEAD~2');
  assert.equal(parseCliArgs(['run', '--mode', 'plan', '--brief', 'b.md']).reviewers, null);
  assert.throws(() => parseCliArgs(['run', '--mode', 'review']), /--brief/);
  assert.throws(() => parseCliArgs(['run', '--mode', 'x', '--brief', 'b']), /mode/);
  assert.throws(() => parseCliArgs(['run', '--mode', 'plan', '--brief', 'b', '--only', 'gpt']), /only/);
  assert.throws(() => parseCliArgs(['nope']), /usage/i);
});

test('staleRunDirs picks run folders older than the limit', () => {
  const now = Date.UTC(2026, 11, 20);
  const day = 86_400_000;
  const dirs = [
    { name: '20261201-101010-review', mtimeMs: now - 19 * day },
    { name: '20261219-101010-plan', mtimeMs: now - 1 * day },
    { name: '20261201-101010-review-2', mtimeMs: now - 19 * day },
    { name: 'not-ours', mtimeMs: now - 30 * day },
  ];
  assert.deepEqual(staleRunDirs(dirs, now, 7), ['20261201-101010-review', '20261201-101010-review-2']);
});
