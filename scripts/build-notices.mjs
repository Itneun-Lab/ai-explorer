// 설치본에 들어가는 제3자 구성요소의 라이선스 전문을 THIRD-PARTY-NOTICES.txt 한 파일로 모은다.
//
//   node scripts/build-notices.mjs           파일을 새로 쓴다(의존성을 바꿨으면 실행해 커밋)
//   node scripts/build-notices.mjs --check   커밋된 파일이 지금 의존성과 다르면 실패한다
//
// 대상:
//  1. 런타임 dependencies의 전이 의존성(package-lock.json에서 dev가 아닌 것)
//  2. 화면 묶음 등에 들어가는 devDependencies: src의 시험이 아닌 파일이 import 하는 패키지와 그 의존성
//  3. 패키지 안에 함께 든 것: ConPTY/OpenConsole, winpty, SQLite, koffi의 vendor
// Electron·Chromium 고지는 electron-builder가 앱 폴더에 따로 넣는다.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = 'THIRD-PARTY-NOTICES.txt';
const COPYLEFT = /\b(A?GPL|LGPL|MPL|EPL|CDDL|SSPL|EUPL|OSL)\b|GPL-/i;
const LICENSE_FILE = /^(licen[cs]e|copying|notice)([-._].*)?$/i;

const read = (p) => readFileSync(join(root, p), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trimEnd();
const json = (p) => JSON.parse(read(p));
const lock = json('package-lock.json').packages;

/** lockfile 안에서 `from` 패키지가 require(name) 할 때 잡히는 항목. */
function lockPath(name, from = '') {
  for (let base = from; ;) {
    const key = `${base ? `${base}/` : ''}node_modules/${name}`;
    if (lock[key]) return key;
    if (!base) return null;
    const i = base.lastIndexOf('/node_modules/');
    base = i < 0 ? '' : base.slice(0, i);
  }
}

function sourceFiles(dir) {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const p = `${dir}/${e.name}`;
    // build-checks와 installer는 시험 전용이라 묶음에 들어가지 않는다.
    if (e.isDirectory()) return ['node_modules', 'build-checks', 'installer'].includes(e.name) ? [] : sourceFiles(p);
    if (!/\.(ts|js|mjs|svelte|css)$/.test(e.name)) return [];
    if (/\.test\.|\.config\.|Harness\./.test(e.name)) return [];
    return [p];
  });
}

/** src가 import 하는 패키지 이름. */
function importedPackages() {
  const found = new Map();
  for (const file of sourceFiles('src')) {
    const text = read(file);
    const code = file.endsWith('.svelte')
      ? [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n')
      : file.endsWith('.css') ? '' : text;
    const specs = ts.preProcessFile(code, true, true).importedFiles.map((f) => f.fileName);
    if (specs.includes('vitest')) continue; // 시험 보조 파일
    for (const m of text.matchAll(/@import\s+(?:url\()?['"]([^'"]+)['"]/g)) specs.push(m[1]);
    for (const s of specs) {
      if (/^[./$]|^node:|^virtual:|^https?:/.test(s)) continue;
      const name = s.split('/').slice(0, s.startsWith('@') ? 2 : 1).join('/');
      // electron은 런타임 자체라 아래 Electron 항목에서 다룬다.
      if (name === 'electron' || builtinModules.includes(name)) continue;
      if (!found.has(name)) found.set(name, file);
    }
  }
  return found;
}

function collectPackages() {
  const keys = new Set(Object.keys(lock).filter((k) => k && !lock[k].dev));
  const queue = [];
  for (const [name, file] of importedPackages()) {
    const key = lockPath(name);
    if (!key) throw new Error(`${file}: package-lock.json에 없는 import "${name}"`);
    queue.push(key);
  }
  const seen = new Set();
  while (queue.length) {
    const key = queue.pop();
    if (seen.has(key)) continue;
    seen.add(key);
    keys.add(key);
    const meta = lock[key];
    for (const dep of Object.keys({ ...meta.dependencies, ...meta.optionalDependencies, ...meta.peerDependencies })) {
      if (dep.startsWith('@types/')) continue; // 형 선언은 묶음에 들어가지 않는다.
      const next = lockPath(dep, key);
      if (next) queue.push(next);
      else if (!meta.peerDependencies?.[dep] && !meta.optionalDependencies?.[dep]) {
        throw new Error(`${key}: package-lock.json에서 의존성 "${dep}"을 찾지 못했습니다`);
      }
    }
  }
  const byId = new Map();
  for (const key of keys) {
    // 다른 운영체제 전용 패키지(fsevents 등)는 Windows 설치본에 들어가지 않는다.
    if (lock[key].os && !lock[key].os.includes('win32')) continue;
    if (!existsSync(join(root, key, 'package.json'))) throw new Error(`${key}가 없습니다. npm ci를 먼저 실행하세요`);
    const pkg = json(`${key}/package.json`);
    if (pkg.version !== lock[key].version) throw new Error(`${key}: 설치된 ${pkg.version} ≠ 잠금 ${lock[key].version}. npm ci 필요`);
    const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
    const files = readdirSync(join(root, key), { withFileTypes: true })
      .filter((e) => e.isFile() && LICENSE_FILE.test(e.name) && !/\.(js|mjs|cjs|ts)$/i.test(e.name))
      .map((e) => e.name).sort();
    byId.set(`${pkg.name}@${pkg.version}`, {
      id: `${pkg.name}@${pkg.version}`,
      license: typeof pkg.license === 'string' ? pkg.license : pkg.license?.type ?? '(표시 없음)',
      author: typeof pkg.author === 'string' ? pkg.author : pkg.author?.name,
      repo,
      texts: files.map((f) => ({ name: f, text: read(`${key}/${f}`) })),
    });
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** 패키지의 package.json에는 드러나지 않는, 안에 함께 든 구성요소. */
function embedded() {
  const conptyDir = 'node_modules/node-pty/third_party/conpty';
  const conpty = readdirSync(join(root, conptyDir)).sort()[0];
  const sqliteHeader = read('node_modules/better-sqlite3/deps/sqlite3/sqlite3.h');
  const sqliteVersion = /#define SQLITE_VERSION\s+"([^"]+)"/.exec(sqliteHeader)?.[1];
  const blessing = sqliteHeader.slice(0, sqliteHeader.indexOf('*/') + 2);
  if (!sqliteVersion || !/disclaims copyright/.test(blessing)) throw new Error('sqlite3.h 머리말을 읽지 못했습니다');
  const item = (id, license, repo, paths) => ({
    id, license, repo, texts: paths.map((p) => ({ name: p.split('/').pop(), text: read(p) })),
  });
  // Vite는 화면 묶음에 modulepreload 보조 코드를 넣는다. 핵심 라이선스 부분만 옮긴다.
  const vite = json('node_modules/vite/package.json').version;
  const viteCore = read('node_modules/vite/LICENSE.md').split('# Licenses of bundled dependencies')[0];
  if (!/MIT License/.test(viteCore)) throw new Error('vite LICENSE.md 형식이 바뀌었습니다');
  return [
    {
      id: `Vite ${vite} (module preload helper in the UI bundle)`, license: 'MIT', repo: 'https://github.com/vitejs/vite',
      texts: [{ name: 'LICENSE.md', text: viteCore }],
    },
    item(`Microsoft Terminal ConPTY (conpty.dll, OpenConsole.exe) ${conpty}, in node-pty`, 'MIT',
      'https://github.com/microsoft/terminal',
      ['scripts/notices/microsoft-terminal-LICENSE.txt', 'scripts/notices/microsoft-terminal-NOTICE.md']),
    item('winpty (winpty.dll, winpty-agent.exe), in node-pty', 'MIT', 'https://github.com/rprichard/winpty',
      ['node_modules/node-pty/deps/winpty/LICENSE']),
    {
      id: `SQLite ${sqliteVersion}, in better-sqlite3`, license: 'Public Domain', repo: 'https://sqlite.org',
      texts: [{ name: 'sqlite3.h', text: blessing }],
    },
    item('node-addon-api, vendored in koffi', 'MIT', 'https://github.com/nodejs/node-addon-api',
      ['node_modules/koffi/vendor/node-addon-api/LICENSE.md']),
    item('node-api-headers, vendored in koffi', 'MIT', 'https://github.com/nodejs/node-api-headers',
      ['node_modules/koffi/vendor/node-api-headers/LICENSE']),
  ];
}

function render(packages) {
  const bar = '='.repeat(78);
  const lines = [
    'THIRD-PARTY NOTICES — AI Explorer',
    '',
    'AI Explorer is distributed with the third-party components listed below.',
    'This file is generated by scripts/build-notices.mjs. Do not edit it by hand.',
    '',
    'Electron (with Node.js, Chromium and FFmpeg) is also part of the application.',
    'Its notices, including the LGPL-2.1 terms of ffmpeg.dll, are in',
    'LICENSE.electron.txt and LICENSES.chromium.html in the application folder.',
    '',
    'Components:',
    ...packages.map((p) => `  ${p.id} — ${p.license}`),
  ];
  for (const p of packages) {
    lines.push('', bar, p.id, `License: ${p.license}`);
    if (p.author) lines.push(`Author: ${p.author}`);
    if (p.repo) lines.push(`Source: ${p.repo}`);
    lines.push(bar);
    if (!p.texts.length) lines.push('', '(The package ships no license file; see the license name and source above.)');
    for (const t of p.texts) lines.push('', `--- ${t.name} ---`, '', t.text);
  }
  return `${lines.join('\n')}\n`;
}

const packages = [...collectPackages(), ...embedded()];
const missing = packages.filter((p) => !p.texts.length);
const copyleft = packages.filter((p) => COPYLEFT.test(p.license) || p.license === '(표시 없음)');
if (missing.length) console.warn(`라이선스 전문이 없는 패키지: ${missing.map((p) => `${p.id} (${p.license})`).join(', ')}`);
if (copyleft.length) console.warn(`확인 필요(카피레프트 또는 라이선스 표시 없음): ${copyleft.map((p) => `${p.id} (${p.license})`).join(', ')}`);

const next = render(packages);
const target = join(root, OUT);
if (process.argv.includes('--check')) {
  const current = existsSync(target) ? readFileSync(target, 'utf8').replace(/\r\n/g, '\n') : '';
  if (current !== next) {
    console.error(`${relative(root, target)}가 의존성과 다릅니다. node scripts/build-notices.mjs 를 실행해 커밋하세요.`);
    process.exit(1);
  }
  console.log(`build-notices: 최신 (${packages.length}개)`);
} else {
  writeFileSync(target, next);
  console.log(`build-notices: ${OUT} (${packages.length}개)`);
}
