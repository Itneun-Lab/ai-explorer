// 공개할 파일만 별도 폴더로 내보낸다(허용 목록). 개발 저장소에는 릴리스 원격을 두지 않는다.
//
//   node scripts/export-release.mjs <빈 대상 폴더> [--allow-dirty]
//
// 대상은 없거나 비어 있어야 한다(.git만 있는 릴리스 저장소 복제본은 빈 것으로 본다).
// git이 추적하는 파일의 작업 트리 내용을 복사한 뒤 개인 문자열을 검사하고, 걸리면 복사한 것을 지우고 실패한다.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 최상위 항목. 새 항목은 둘 중 하나에 넣어야 내보내기가 된다. */
const ALLOW = new Set([
  '.gitattributes', '.github', '.gitignore', 'LICENSE', 'NOTICE', 'README.md', 'THIRD-PARTY-NOTICES.txt',
  'build.bat', 'electron.vite.config.ts', 'installer', 'package-lock.json', 'package.json', 'resources',
  'scripts', 'src', 'tsconfig.electron.json', 'tsconfig.json', 'vitest.config.ts',
]);
const EXCLUDE = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'debug', 'docs']);
/** 허용한 폴더 안의 내부용 파일. */
const EXCLUDE_FILES = new Set(['resources/skills/cross-check/DESIGN.md']);

/** 이메일 검사에서 빼는 파일: 제3자 라이선스의 저작자 주소와 npm 잠금 파일. */
const EMAIL_EXEMPT = (f) => f === 'THIRD-PARTY-NOTICES.txt' || f === 'package-lock.json' || f.startsWith('scripts/notices/');
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9-])/g;
const EMAIL_OK = [
  /^noreply@/i, /@users\.noreply\.github\.com$/i, /@([a-z0-9-]+\.)*example(\.(com|org|net))?$/i,
  /^git@github\.com$/i,
  /^pw@fcm\.googleapis\.com$/i, // guards.test.ts: URL에 계정이 섞인 주소를 거절하는 시험
  /@\dx\.(png|jpg)$/i,          // icon@2x.png
  /@[a-z0-9]+\.dll$/i,          // setup.iss: 'GetCurrentProcessId@kernel32.dll'
  /\.(invalid|test)$/i,          // 실제로 쓸 수 없는 예약 도메인(RFC 2606)
];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const RULES = [
  // 지금 PC의 사용자 이름이 든 프로필 경로(\, /, 이스케이프한 \\, claude 폴더 이름의 -).
  ['개인 프로필 경로', new RegExp(`Users(?:[\\\\/]+|-)${escapeRe(userInfo().username)}(?![A-Za-z0-9_])`, 'i')],
  ['회사 문자열', new RegExp(['forus', 'lab'].join(''), 'i')],
  ['GitHub 토큰', /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/],
  ['API 키 모양', /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/],
  ['AWS 키 모양', /AKIA[0-9A-Z]{16}/],
  ['개인 키', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

function fail(message) {
  console.error(`export-release: ${message}`);
  process.exit(1);
}

const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

const args = process.argv.slice(2);
const allowDirty = args.includes('--allow-dirty');
const rest = args.filter((a) => a !== '--allow-dirty');
if (rest.length !== 1 || rest[0].startsWith('-')) fail('사용법: node scripts/export-release.mjs <빈 대상 폴더> [--allow-dirty]');
const out = resolve(rest[0]);
const fromRoot = relative(root, out);
// 다른 드라이브면 relative()가 절대 경로를 돌려준다.
if (!isAbsolute(fromRoot) && fromRoot.split(sep)[0] !== '..') fail('대상은 저장소 밖이어야 합니다');
if (existsSync(out) && readdirSync(out).some((n) => n !== '.git')) fail(`대상 폴더가 비어 있지 않습니다: ${out}`);

const dirty = git('status', '--porcelain', '--untracked-files=no').trimEnd();
if (dirty && !allowDirty) fail(`커밋하지 않은 변경이 있습니다(--allow-dirty로만 허용):\n${dirty}`);

const tracked = git('ls-files', '-z').split('\0').filter(Boolean);
const unknown = [...new Set(tracked.map((f) => f.split('/')[0]))].filter((t) => !ALLOW.has(t) && !EXCLUDE.has(t));
if (unknown.length) fail(`허용·제외 어느 목록에도 없는 최상위 항목: ${unknown.join(', ')}`);
const files = tracked.filter((f) => ALLOW.has(f.split('/')[0]) && !EXCLUDE_FILES.has(f)).sort();

const untracked = git('ls-files', '-z', '--others', '--exclude-standard').split('\0')
  .filter((f) => f && ALLOW.has(f.split('/')[0]));
if (untracked.length) console.warn(`경고: git에 없는 파일은 내보내지 않습니다:\n  ${untracked.join('\n  ')}`);

for (const f of files) {
  const s = existsSync(join(root, f)) ? lstatSync(join(root, f)) : null;
  if (!s?.isFile()) fail(`추적 파일이 없거나 일반 파일이 아닙니다: ${f}`);
}

const created = !existsSync(out);
let bytes = 0;
for (const f of files) {
  const to = join(out, ...f.split('/'));
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(join(root, f), to);
  bytes += lstatSync(to).size;
}

const found = [];
for (const f of files) {
  // 이진 파일도 그대로 읽는다: ASCII 문자열은 남는다.
  readFileSync(join(out, ...f.split('/')), 'utf8').split('\n').forEach((line, i) => {
    for (const [label, re] of RULES) if (re.test(line)) found.push(`${f}:${i + 1}: ${label}`);
    if (EMAIL_EXEMPT(f)) return;
    for (const m of line.match(EMAIL) ?? []) {
      if (!EMAIL_OK.some((ok) => ok.test(m))) found.push(`${f}:${i + 1}: 이메일 ${m}`);
    }
  });
}

if (found.length) {
  // 걸린 트리가 게시되지 않게 복사한 것만 지운다(.git은 남긴다).
  const dirs = new Set();
  for (const f of files) {
    const to = join(out, ...f.split('/'));
    rmSync(to, { force: true });
    for (let d = dirname(to); d.startsWith(out + sep); d = dirname(d)) dirs.add(d);
  }
  if (created) dirs.add(out);
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
    if (!readdirSync(d).length) rmdirSync(d);
  }
  fail(`개인 문자열 ${found.length}건:\n  ${found.join('\n  ')}`);
}

console.log(files.join('\n'));
console.log(`export-release: ${files.length}개, ${(bytes / 1024 / 1024).toFixed(2)} MiB (${bytes}바이트) → ${out}`);
