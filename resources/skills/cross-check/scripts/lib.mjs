// Pure helpers for cross-check.mjs (no I/O), tested by lib.test.mjs.

export const MODES = ['review', 'plan', 'stuck'];
/** Who can review (gemini = the agy CLI). */
export const REVIEWERS = ['claude', 'codex', 'gemini'];
/** Who can do the work and call this script (`--self`); the skill is
 *  installed per CLI with its own name filled in. */
export const SELVES = ['claude', 'codex', 'agy', 'opencode'];
/** The reviewer a working CLI must never be asked to be. */
const SELF_AS_REVIEWER = { claude: 'claude', codex: 'codex', agy: 'gemini', opencode: null };

/** Reviewers for the CLI doing the work: `config.reviewers[self]`, else every
 *  other reviewer. The working CLI itself is always left out. */
export function reviewersFor(self, config) {
  if (!SELVES.includes(self)) throw new Error(`--self must be one of ${SELVES.join(', ')}`);
  const own = SELF_AS_REVIEWER[self];
  const chosen = Array.isArray(config?.reviewers?.[self]) ? config.reviewers[self] : REVIEWERS;
  return chosen.filter((r, i) => REVIEWERS.includes(r) && r !== own && chosen.indexOf(r) === i);
}

/** The command behind each reviewer and what the user runs to set it up
 *  (same commands as AI Explorer's install dialog). */
export const CLI = {
  claude: {
    command: 'claude',
    install: 'npm install -g @anthropic-ai/claude-code 로 설치한 뒤 claude 를 한 번 실행해 로그인',
  },
  codex: {
    command: 'codex',
    install: 'npm install -g @openai/codex 로 설치한 뒤 codex login 으로 로그인',
    login: 'codex login',
  },
  gemini: {
    command: 'agy',
    install: 'PowerShell에서 irm https://antigravity.google/cli/install.ps1 | iex 로 설치한 뒤 agy 를 한 번 실행해 로그인',
  },
};

/** Reviewer logs mix UTF-8 (the CLIs) and the console code page (cmd.exe's
 *  own errors, CP949 on Korean Windows): decode line by line. */
export function decodeLog(buf) {
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const ansi = new TextDecoder('euc-kr');
  const lines = [];
  let start = 0;
  for (let i = 0; i <= buf.length; i++) {
    if (i < buf.length && buf[i] !== 0x0A) continue;
    const line = buf.subarray(start, Math.min(i + 1, buf.length));
    try { lines.push(utf8.decode(line)); } catch { lines.push(ansi.decode(line)); }
    start = i + 1;
  }
  return lines.join('');
}

/** Last `n` non-empty lines of a log, for error messages. */
export function tailLines(text, n) {
  return String(text).split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim()).slice(-n).join('\n');
}

/** Why a reviewer cannot run and what the user should do, or null when it can.
 *  probe: { found, login?: { status, text } } — login is `codex login status`;
 *  status null (hung or not run) proves nothing, so the reviewer is still tried. */
export function cliProblem(reviewer, probe) {
  const cli = CLI[reviewer];
  if (!probe.found) {
    return { reviewer, problem: `${cli.command} CLI가 설치되어 있지 않음(PATH에서 찾지 못함)`, fix: cli.install };
  }
  const login = probe.login;
  if (reviewer === 'codex' && login && login.status != null && login.status !== 0) {
    if (/not logged in/i.test(login.text)) return { reviewer, problem: 'codex에 로그인되어 있지 않음', fix: cli.login };
    return { reviewer, problem: `codex 실행 확인 실패: ${tailLines(login.text, 3) || `exit code ${login.status}`}`, fix: cli.install };
  }
  return null;
}

/** True when the reviewer passed the install/login check less than `maxAgeMs`
 *  ago. Only passes are remembered: a failing reviewer is checked every run,
 *  so installing or logging in takes effect at once. */
export function recentlyOk(entry, nowMs, maxAgeMs) {
  const at = entry?.okAt;
  return typeof at === 'number' && at <= nowMs && nowMs - at < maxAgeMs;
}

/** `agy usage` → the "Gemini Models" remaining percentages. */
export function parseAgyUsage(text) {
  const out = { fiveHourLeft: null, weeklyLeft: null };
  for (const line of String(text).split(/\r?\n/)) {
    const cols = line.split('\t').map((c) => c.trim());
    if (cols[0] !== 'Gemini Models' || cols.length < 3) continue;
    const pct = Number.parseFloat(cols[2]);
    if (!Number.isFinite(pct)) continue;
    if (/five hour/i.test(cols[1])) out.fiveHourLeft = Math.round(pct);
    else if (/weekly/i.test(cols[1])) out.weeklyLeft = Math.round(pct);
  }
  return out;
}

/** The last `rate_limits` object in codex rollout lines (JSONL), or null. */
export function latestRateLimits(lines) {
  let last = null;
  for (const line of lines) {
    if (!line.includes('"rate_limits"')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    const p = ev?.payload ?? {};
    const rl = p.rate_limits ?? p.info?.rate_limits;
    if (rl && typeof rl === 'object') last = rl;
  }
  return last;
}

/** Remaining % per codex window; a window whose reset time passed is unused. */
export function codexLeft(rateLimits, nowMs) {
  const left = (w) => {
    if (!w || typeof w.used_percent !== 'number') return null;
    if (typeof w.resets_at === 'number' && w.resets_at * 1000 <= nowMs) return 100;
    return Math.max(0, Math.round(100 - w.used_percent));
  };
  return { fiveHourLeft: left(rateLimits?.primary), weeklyLeft: left(rateLimits?.secondary) };
}

/** Human-readable reasons a reviewer's quota is low. Unknown (null) is not low. */
export function lowReasons(quota, th) {
  const reasons = [];
  for (const [name, q] of Object.entries(quota)) {
    if (q?.fiveHourLeft != null && q.fiveHourLeft < th.fiveHourLeftBelow) reasons.push(`${name}: 5시간 한도 ${q.fiveHourLeft}% 남음`);
    if (q?.weeklyLeft != null && q.weeklyLeft < th.weeklyLeftBelow) reasons.push(`${name}: 주간 한도 ${q.weeklyLeft}% 남음`);
  }
  return reasons;
}

const TASKS = {
  review: [
    'Task: review the change for real defects: correctness bugs, regressions, data loss, security,',
    'concurrency and error handling, unhandled edge cases, and missing tests on risky paths. Skip style and naming nits.',
    'For each finding give: severity (high/medium/low), file:line, the concrete failure scenario',
    '(inputs or state -> wrong result), and a suggested fix. At most 10 findings, most severe first.',
    'If you find nothing significant, say so plainly.',
  ],
  plan: [
    'Task: critique the plan or design in the briefing before it is implemented. Look for wrong assumptions,',
    'missing cases, risky steps or ordering, and simpler alternatives. For each point give: importance',
    '(high/medium/low), the concern with its reason, and what to do instead. Also say briefly which parts',
    'are sound. At most 10 points.',
  ],
  stuck: [
    'Task: the agent is stuck on the problem in the briefing (symptoms and what was tried). Propose the most',
    'likely root causes, ranked. For each: why you suspect it, the evidence to check (specific files, logs or',
    'read-only commands), and how to confirm or rule it out. Do not repeat approaches the briefing says already',
    'failed. End with the single next experiment you would run.',
  ],
};

/** How each reviewer may look around. agy's headless mode cannot ask for the
 *  "command" permission: a denied command ends its turn with no answer at all. */
const TOOL_RULES = {
  claude: ['- Use Read, Grep and Glob to look at files; shell commands are not available here.'],
  codex: ['- Read-only shell commands (git diff/log/show, rg, Get-Content) are fine; the sandbox blocks writes.'],
  gemini: [
    '- Do not run shell or terminal commands: they cannot be approved here, and a denied one ends your turn',
    '  with no answer. Use your built-in file viewing and search tools instead.',
  ],
};

const SELF_NAME = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity', opencode: 'OpenCode' };

/** The instructions file a reviewer is pointed at. `self` is the CLI that asked. */
export function buildPrompt(mode, { reviewer, self = 'claude', cwd, briefPath, diffPath }) {
  const task = TASKS[mode];
  if (!task) throw new Error(`unknown mode: ${mode}`);
  const tools = TOOL_RULES[reviewer];
  if (!tools) throw new Error(`unknown reviewer: ${reviewer}`);
  return [
    `You are an independent reviewer. Another AI coding agent (${SELF_NAME[self] ?? self}) is working in the repository at ${cwd}`,
    'and asked for your opinion.',
    '',
    'Rules:',
    '- You are read-only. Do not modify, create or delete any file, do not run commands that change anything,',
    '  and do not write plans or artifacts. Put your whole answer in your final reply.',
    `- Read the briefing at ${briefPath} first.`,
    ...(diffPath ? [`- The change is in ${diffPath} (git diff; untracked files, if any, are listed at its end).`] : []),
    '- You may read any file in the repository to check your points. Base every point on what the code',
    '  actually says and cite file:line.',
    ...tools,
    '- Be concise. No praise, no restating the briefing.',
    '- Your final reply must be the complete answer, not a progress note ("I am checking ..."). Finish all',
    `  checks first, then end the reply with a line containing only ${END_MARKER}.`,
    '',
    ...task,
    '',
  ].join('\n');
}

/** Last line of a complete answer. Gemini sometimes ends its turn with a
 *  progress note instead of the answer; a missing marker shows that. */
export const END_MARKER = 'END-OF-ANSWER';
export const NUDGE = `Continue: finish your checks and give your complete answer now in this reply, ending with a line containing only ${END_MARKER}.`;

export function hasEndMarker(text) {
  return /^[\s*_`#>-]*END-OF-ANSWER[\s*_`]*$/m.test(String(text));
}

export function stripEndMarker(text) {
  return String(text).replace(/^[\s*_`#>-]*END-OF-ANSWER[\s*_`]*$/gm, '').trim();
}

/** One follow-up in the same (run) folder: `--continue` picks the reviewer's conversation. */
export function agyContinueArgs({ model, repo, timeoutSec }) {
  return ['-p', NUDGE, '--continue', '--add-dir', repo, '--model', model, '--mode', 'plan', '--print-timeout', `${timeoutSec}s`];
}

/** Claude as a reviewer. `--tools` decides which built-in tools exist
 *  (`--allowedTools` would only pre-approve them); `--restricted` also drops
 *  the code-running tools and ignores user/project settings such as hooks;
 *  `--strict-mcp-config` loads no MCP server; dontAsk denies anything else
 *  instead of waiting for an answer. No saved session, so `claude --continue`
 *  in any folder (AI Explorer's tab restore) never resumes it. */
export function claudeArgs({ model, effort, instruction, repo, runDir }) {
  return [
    '-p', instruction, '--restricted', '--tools', 'Read,Grep,Glob', '--strict-mcp-config',
    '--permission-mode', 'dontAsk', '--model', model, '--effort', effort,
    '--add-dir', repo, '--add-dir', runDir, '--no-session-persistence',
  ];
}

/** npm installs a .cmd shim on Windows, which only cmd.exe can start; the
 *  official installers put a real .exe on PATH. */
export function needsCmdShell(resolvedPath) {
  return typeof resolvedPath === 'string' && /\.(cmd|bat)$/i.test(resolvedPath);
}

/** The first `where`/`which` result that can be started directly (npm also
 *  puts an extensionless sh script on PATH next to the .cmd). */
export function pickExecutable(whereOutput) {
  const lines = String(whereOutput).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /\.(exe|cmd|bat|com)$/i.test(l)) ?? null;
}

/** Built-in settings; config.json (if any) is merged on top by mergeConfig. */
export const DEFAULT_CONFIG = {
  timeoutSeconds: 600,
  cliCheckHours: 24,
  lowQuota: { fiveHourLeftBelow: 20, weeklyLeftBelow: 15 },
  reviewers: {
    claude: ['codex', 'gemini'],
    codex: ['claude', 'gemini'],
    agy: ['claude', 'codex'],
    opencode: ['claude', 'codex', 'gemini'],
  },
  modes: {
    review: {
      claude: { model: 'opus', effort: 'high' },
      codex: { model: 'gpt-6.2-sol', effort: 'high' },
      gemini: { model: 'gemini-4-neon-high' },
    },
    plan: {
      claude: { model: 'opus', effort: 'high' },
      codex: { model: 'gpt-6.2-astra', effort: 'high' },
      gemini: { model: 'gemini-4-neon-high' },
    },
    stuck: {
      claude: { model: 'opus', effort: 'xhigh' },
      codex: { model: 'gpt-6.2-astra', effort: 'xhigh' },
      gemini: { model: 'gemini-4-neon-xhigh' },
    },
  },
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Defaults with the user's config.json on top (objects merged, everything
 *  else replaced), so a config kept from an older version still gets new keys. */
export function mergeConfig(defaults, user) {
  if (!isPlainObject(user)) return structuredClone(defaults);
  const out = structuredClone(defaults);
  for (const [k, v] of Object.entries(user)) {
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? mergeConfig(out[k], v) : structuredClone(v);
  }
  return out;
}

/** The Claude copy of the skill passes `--self claude`. opencode also reads
 *  ~/.claude/skills, so it may run that copy; Claude Code sets CLAUDECODE=1
 *  for its commands, and without it the caller is someone else. */
export function selfCheck({ self, selfGiven }, env) {
  if (self === 'claude' && selfGiven && env.CLAUDECODE !== '1') {
    return 'This is the Claude Code copy of the skill, but the caller is not Claude Code. Run it again with --self set to your own CLI: codex, agy or opencode.';
  }
  return null;
}

export function codexArgs({ model, effort, cwd, outFile }) {
  return [
    'exec', '-s', 'read-only', '--skip-git-repo-check', '--color', 'never', '-m', model,
    '-c', `model_reasoning_effort=${effort}`, '-C', cwd, '-o', outFile, '-',
  ];
}

/** agy runs in the run folder with the repo added: `agy --continue` picks the
 *  newest conversation *per folder*, print-mode ones included, so a reviewer
 *  started in the repo would be resumed by the user's own agy tab there. */
export function agyArgs({ model, instruction, timeoutSec, repo }) {
  return ['-p', instruction, '--add-dir', repo, '--model', model, '--mode', 'plan', '--print-timeout', `${timeoutSec}s`];
}

/** One command line for `cmd.exe /d /s /c "…"` (codex is a .cmd shim on Windows). */
export function cmdLine(cmd, args) {
  return [cmd, ...args].map((a) => {
    if (/["%\r\n]/.test(a)) throw new Error(`argument has a character cmd.exe would mangle (" or % or newline): ${a}`);
    return a === '' || /[\s&|<>^()]/.test(a) ? `"${a}"` : a;
  }).join(' ');
}

const USAGE = 'usage: cross-check.mjs quota [--self <cli>] | run --mode review|plan|stuck --brief <file> [--self claude|codex|agy|opencode] [--cwd <dir>] [--base <git ref>] [--only <reviewer>[,<reviewer>]] [--confirmed] [--timeout <seconds>]';

/** `reviewers` stays null unless `--only` names some (comma-separated); the
 *  caller then takes them from the config with reviewersFor(self, config). */
export function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  if (command === 'quota') {
    const i = rest.indexOf('--self');
    const self = i >= 0 ? rest[i + 1] : 'claude';
    if (!SELVES.includes(self)) throw new Error(`--self must be one of ${SELVES.join(', ')}. ${USAGE}`);
    return { command, self, selfGiven: i >= 0 };
  }
  if (command !== 'run') throw new Error(USAGE);
  const o = { command, mode: null, brief: null, cwd: null, base: null, self: 'claude', selfGiven: false, reviewers: null, confirmed: false, timeout: null };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = () => {
      const v = rest[++i];
      if (v === undefined) throw new Error(`${a} needs a value. ${USAGE}`);
      return v;
    };
    if (a === '--mode') o.mode = next();
    else if (a === '--brief') o.brief = next();
    else if (a === '--cwd') o.cwd = next();
    else if (a === '--base') o.base = next();
    else if (a === '--self') { o.self = next(); o.selfGiven = true; }
    else if (a === '--only') {
      const list = [...new Set(next().split(',').map((x) => x.trim()).filter(Boolean))];
      for (const r of list) {
        if (!REVIEWERS.includes(r)) throw new Error(`--only takes ${REVIEWERS.join(', ')} (comma-separated). ${USAGE}`);
      }
      o.reviewers = list;
    } else if (a === '--confirmed') o.confirmed = true;
    else if (a === '--timeout') o.timeout = Number(next());
    else throw new Error(`unknown option ${a}. ${USAGE}`);
  }
  if (!MODES.includes(o.mode)) throw new Error(`--mode must be review, plan or stuck. ${USAGE}`);
  if (!o.brief) throw new Error(`--brief is required. ${USAGE}`);
  if (!SELVES.includes(o.self)) throw new Error(`--self must be one of ${SELVES.join(', ')}. ${USAGE}`);
  if (o.reviewers && reviewersFor(o.self, { reviewers: { [o.self]: o.reviewers } }).length !== o.reviewers.length) {
    throw new Error(`--only ${o.reviewers.join(',')}: ${o.self} cannot review itself. ${USAGE}`);
  }
  return o;
}

/** Run folders (named <yyyymmdd>-<hhmmss>-<mode>[-<n>]) older than `days`. */
export function staleRunDirs(dirs, nowMs, days) {
  return dirs
    .filter((d) => /^\d{8}-\d{6}-(review|plan|stuck)(-\d+)?$/.test(d.name) && nowMs - d.mtimeMs > days * 86_400_000)
    .map((d) => d.name);
}
