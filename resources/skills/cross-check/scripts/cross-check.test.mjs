// End-to-end run of cross-check.mjs with a fake codex on PATH: catches
// mistakes the pure lib tests cannot (a constant lost from the script, the
// review diff, the install-check cache). Run: node --test scripts/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'cross-check.mjs');
const isWin = process.platform === 'win32';

function whereGit() {
  const r = spawnSync(isWin ? 'where' : 'which', ['git'], { encoding: 'utf8' });
  const first = r.stdout.split(/\r?\n/).find((l) => /git(\.exe)?$/i.test(l.trim()));
  return first ? dirname(first.trim()) : null;
}

test('review run: diff, fake codex answer, remembered install check', { skip: !isWin && 'Windows only' }, () => {
  const gitDir = whereGit();
  assert.ok(gitDir, 'git must be on PATH');
  const root = mkdtempSync(join(tmpdir(), 'cc-e2e-'));
  try {
    const bin = join(root, 'bin');
    const home = join(root, 'home');
    const tmp = join(root, 'tmp');
    const repo = join(root, 'repo');
    for (const d of [bin, home, tmp, repo]) mkdirSync(d);
    writeFileSync(join(bin, 'fake-codex.cjs'), [
      "const fs = require('fs');",
      'const a = process.argv.slice(2);',
      "if (a[0] === 'login') { console.log('Logged in'); process.exit(0); }",
      "if (a[0] === 'exec') {",
      "  const o = a[a.indexOf('-o') + 1];",
      "  process.stdin.resume(); process.stdin.on('end', () => { fs.writeFileSync(o, 'looks fine\\n\\nEND-OF-ANSWER\\n'); process.exit(0); });",
      '} else process.exit(2);',
    ].join('\n'));
    writeFileSync(join(bin, 'codex.cmd'), `@"${process.execPath}" "%~dp0fake-codex.cjs" %*\r\n`);

    const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    git('init', '-q');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
    writeFileSync(join(repo, 'a.txt'), 'two\n');
    // A codex.cmd inside the reviewed repo must never be the one that runs
    // (where.exe searches the current folder first unless told $PATH:).
    writeFileSync(join(repo, 'codex.cmd'), '@echo planted & exit /b 9\r\n');
    const brief = join(root, 'brief.md');
    writeFileSync(brief, 'Changed a.txt.\n');

    const sys = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
    const env = {
      ...process.env,
      PATH: [bin, gitDir, sys, process.env.SystemRoot ?? 'C:\\Windows'].join(';'),
      TEMP: tmp, TMP: tmp, USERPROFILE: home, HOME: home, CLAUDECODE: '1',
    };
    const run = () => spawnSync(process.execPath, [SCRIPT, 'run', '--self', 'claude', '--only', 'codex',
      '--mode', 'review', '--brief', brief, '--cwd', repo], { cwd: repo, env, encoding: 'utf8', timeout: 60_000 });

    const r = run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const res = JSON.parse(r.stdout);
    assert.equal(res.status, 'done');
    assert.equal(res.self, 'claude');
    assert.deepEqual(res.results.map((x) => [x.reviewer, x.ok]), [['codex', true]]);
    assert.match(readFileSync(join(res.runDir, 'diff.patch'), 'utf8'), /\+two/);
    assert.match(readFileSync(res.results[0].output, 'utf8'), /looks fine/);
    const state = JSON.parse(readFileSync(join(tmp, 'cross-check', 'cli-state.json'), 'utf8'));
    assert.ok(state.codex?.okAt, 'a passed check is remembered');

    // Without codex on PATH the run stops with exit 4 and says why.
    rmSync(join(tmp, 'cross-check', 'cli-state.json'));
    rmSync(join(bin, 'codex.cmd'));
    const r2 = run();
    assert.equal(r2.status, 4, r2.stdout + r2.stderr);
    assert.equal(JSON.parse(r2.stdout).status, 'cli-missing');
    assert.ok(existsSync(join(tmp, 'cross-check')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
