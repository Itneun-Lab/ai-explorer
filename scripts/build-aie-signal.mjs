// Builds resources/bin/aie-signal.exe from resources/aie-signal/aie-signal.c
// with MSVC (found through vswhere; node-pty's build needs the same tools).
// The CLIs start this program once per signal (agy twice a second), so it is
// a tiny native exe: static CRT (no VC++ runtime needed on a clean PC),
// kernel32 only. See docs/superpowers/specs/2026-12-15-cli-signals-design.md.
//
//   node scripts/build-aie-signal.mjs           build when missing or older than the source
//   node scripts/build-aie-signal.mjs --force   always build
//
// Run by `build:electron` (like ensure-conpty) and shipped by electron-builder
// (package.json build.extraResources). Without the exe the daemon simply turns
// the signals off and keeps the old way of reading the screen.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') process.exit(0);

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'resources', 'aie-signal', 'aie-signal.c');
const outDir = join(root, 'resources', 'bin');
const out = join(outDir, 'aie-signal.exe');
const objDir = join(root, 'build', 'aie-signal-obj');
const force = process.argv.includes('--force');

if (!force && existsSync(out) && statSync(out).mtimeMs >= statSync(src).mtimeMs) {
  console.log(`build-aie-signal: up to date (${out})`);
  process.exit(0);
}

function vcvarsall() {
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const vswhere = join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (!existsSync(vswhere)) return null;
  const r = spawnSync(vswhere, [
    '-latest', '-products', '*',
    '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    '-property', 'installationPath',
  ], { encoding: 'utf8' });
  const dir = r.status === 0 ? r.stdout.trim().split(/\r?\n/)[0] : '';
  if (!dir) return null;
  const bat = join(dir, 'VC', 'Auxiliary', 'Build', 'vcvarsall.bat');
  return existsSync(bat) ? bat : null;
}

const bat = vcvarsall();
if (!bat) {
  console.error('build-aie-signal: MSVC (Visual Studio C++ build tools) not found; needed to build aie-signal.exe');
  process.exit(1);
}

const arch = process.env.npm_config_arch || process.arch;
const target = arch === 'arm64' ? 'x64_arm64' : 'x64';
mkdirSync(outDir, { recursive: true });
rmSync(objDir, { recursive: true, force: true });
mkdirSync(objDir, { recursive: true });

// One cmd line, passed through as written (windowsVerbatimArguments): vcvars
// sets the environment, cl compiles and links in the same cmd.exe.
const cl = [
  'cl', '/nologo', '/O1', '/Os', '/MT', '/W3', '/DUNICODE', '/D_UNICODE', '/D_CRT_SECURE_NO_WARNINGS',
  `/Fo"${objDir}\\\\"`, `/Fe"${out}"`, `"${src}"`,
  '/link', '/INCREMENTAL:NO', '/SUBSYSTEM:CONSOLE', 'kernel32.lib',
].join(' ');
const line = `call "${bat}" ${target} >nul && ${cl}`;
// vcvarsall runs vswhere by bare name, which this variable (set by some
// hardened shells) stops cmd.exe from finding in the current folder.
const env = { ...process.env };
for (const k of Object.keys(env)) if (k.toLowerCase() === 'nodefaultcurrentdirectoryinexepath') delete env[k];
const r = spawnSync(process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
  stdio: 'inherit',
  env,
  windowsVerbatimArguments: true,
});
rmSync(objDir, { recursive: true, force: true });
if (r.status !== 0 || !existsSync(out)) {
  console.error('build-aie-signal: compile failed');
  process.exit(1);
}
console.log(`build-aie-signal: ${out} (${statSync(out).size} bytes)`);
