import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { RulesPaths } from './agentRules.js';
import {
  applyGroup, buildGroupFiles, cleanupOpencode, findSkillsBundle, groupDirOf, groupRoot, listSkills, loadBundle,
  removeGroup, renderTemplate, SKILL_BACKUP_KEEP, SKILL_MARKER, SKILL_TOOLS, stagingRootFor,
  type SkillsContext, type SkillTool,
} from './skills.js';

let root: string;
let paths: RulesPaths;
let bundle: string;
let ctx: SkillsContext;
const ALL: Record<SkillTool, boolean> = { claude: true, codex: true, agy: true };
let clock = 0;

const put = (p: string, data: string | Buffer): void => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, data);
};
const sha = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');

function writeBundle(version = '1.0.0', body = 'Run `node "{{SKILL_DIR}}/run.mjs" --self {{CLI}}`'): void {
  put(join(bundle, 'catalog.json'), JSON.stringify({
    group: { name: 'grp', version, title: '묶음', description: '시험용 묶음' },
    skills: [
      { name: 'demo', title: '데모', description: '시험용', preserve: ['config.json'], exclude: ['DESIGN.md', 'scripts/*.test.mjs'] },
      { name: 'withguest', title: '포함', description: '포함 시험', include: [{ from: 'shared/guest', to: 'scripts/guest' }] },
    ],
  }));
  put(join(bundle, 'demo', 'SKILL.md'), [
    '---', 'name: demo', '---', body, 'see {{GROUP}}:withguest',
    '<!-- only:claude -->', 'claude only', '<!-- /only -->',
    '<!-- only:codex,agy -->', 'codex or agy', '<!-- /only -->',
    '<!-- only:opencode -->', 'opencode only', '<!-- /only -->',
  ].join('\n'));
  put(join(bundle, 'demo', 'config.json'), '{"a":1}\n');
  put(join(bundle, 'demo', 'DESIGN.md'), '# notes {{NOT_A_VAR}}\n');
  put(join(bundle, 'demo', 'scripts', 'run.mjs'), 'console.log("{{SKILL_DIR}} stays as is in scripts")\n');
  put(join(bundle, 'demo', 'scripts', 'lib.test.mjs'), 'test\n');
  put(join(bundle, 'withguest', 'SKILL.md'), '---\nname: withguest\n---\n{{SKILL_DIR}}\n');
  put(join(bundle, 'shared', 'guest', 'UiDriver.psm1'), 'driver\n');
}

/** A folder as 3.5.36 left it: files plus its per-skill marker. */
function writeOldInstall(dir: string, name: string, cli: string, files: Record<string, string>): void {
  for (const [rel, data] of Object.entries(files)) put(join(dir, ...rel.split('/')), data);
  put(join(dir, SKILL_MARKER), JSON.stringify({
    app: 'ai-explorer', name, cli, version: '1.0.0', contentHash: 'x',
    files: Object.fromEntries(Object.entries(files).map(([r, d]) => [r, sha(d)])), installedAt: '2026-12-06T00:00:00.000Z',
  }));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aie-skills-'));
  paths = {
    home: join(root, 'home'),
    claudeDir: join(root, 'home', '.claude'),
    codexDir: join(root, 'home', '.codex'),
    geminiDir: join(root, 'home', '.gemini'),
    opencodeDir: join(root, 'home', '.config', 'opencode'),
  };
  bundle = join(root, 'bundle');
  writeBundle();
  clock = 0;
  ctx = {
    bundleDir: bundle, paths, backupDir: join(root, 'app', 'backups', 'skills'),
    // A new millisecond per call keeps backup names distinct and ordered.
    now: () => new Date(2026, 11, 6, 12, 0, 0, clock++),
  };
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const snap = (installed = ALL) => listSkills(ctx, installed);
const status = (tool: SkillTool, installed = ALL) => snap(installed).clis[tool];
const apply = (tool: SkillTool, installed = ALL) => applyGroup(ctx, installed, tool, status(tool, installed).stateHash);
const remove = (tool: SkillTool) => removeGroup(ctx, tool, status(tool).stateHash);
const gdir = (tool: SkillTool): string => groupDirOf(tool, paths, 'grp');
const sdir = (tool: SkillTool, name = 'demo'): string => join(gdir(tool), 'skills', name);

describe('renderTemplate', () => {
  const vars = { skillDir: 'C:\\Users\\a b\\.codex\\skills\\x', cli: 'codex' as const, group: 'grp' };

  it('fills the folder, CLI and group and keeps only the blocks for this CLI', () => {
    const out = renderTemplate('dir={{SKILL_DIR}} cli={{CLI}} {{GROUP}}:other\n<!-- only:claude -->\nA\n<!-- /only -->\n<!-- only:codex,agy -->\nB\n<!-- /only -->\nend', vars);
    expect(out).toBe('dir=C:/Users/a b/.codex/skills/x cli=codex grp:other\nB\nend');
  });

  it('keeps $ sequences in a path literally', () => {
    expect(renderTemplate('{{SKILL_DIR}}', { skillDir: "C:/u/$&$'$`$1", cli: 'agy', group: 'g' })).toBe("C:/u/$&$'$`$1");
  });

  it('keeps CRLF line endings', () => {
    expect(renderTemplate('a\r\n<!-- only:codex -->\r\nb\r\n<!-- /only -->\r\nc', vars)).toBe('a\r\nb\r\nc');
  });

  it.each([
    ['unclosed block', '<!-- only:codex -->\nx'],
    ['nested block', '<!-- only:codex -->\n<!-- only:agy -->\n<!-- /only -->\n<!-- /only -->'],
    ['stray close', 'x\n<!-- /only -->'],
    ['unknown CLI', '<!-- only:gemini -->\nx\n<!-- /only -->'],
    ['marker not on its own line', 'text <!-- only:codex --> more'],
    ['unknown variable', 'x {{HOME}}'],
  ])('rejects %s', (_label, text) => {
    expect(() => renderTemplate(text, vars)).toThrow();
  });
});

describe('loadBundle', () => {
  it('needs the group, and no skill may be named like it', () => {
    const cat = JSON.parse(readFileSync(join(bundle, 'catalog.json'), 'utf8'));
    put(join(bundle, 'catalog.json'), JSON.stringify({ skills: cat.skills }));
    expect(() => loadBundle(bundle)).toThrow(/group/);
    put(join(bundle, 'catalog.json'), JSON.stringify({ ...cat, skills: [...cat.skills, { name: 'grp', title: 't', description: 'd' }] }));
    expect(() => loadBundle(bundle)).toThrow(/묶음 이름/);
  });
});

describe('buildGroupFiles', () => {
  it('puts the manifest where each CLI reads it and the skills under skills/', () => {
    const b = loadBundle(bundle);
    const claude = buildGroupFiles(b, bundle, 'claude', '/c/grp');
    expect([...claude.keys()].sort()).toEqual([
      '.claude-plugin/plugin.json', 'skills/demo/SKILL.md', 'skills/demo/config.json', 'skills/demo/scripts/run.mjs',
      'skills/withguest/SKILL.md', 'skills/withguest/scripts/guest/UiDriver.psm1',
    ]);
    expect(JSON.parse(claude.get('.claude-plugin/plugin.json')!.toString())).toEqual({ name: 'grp', version: '1.0.0', description: '시험용 묶음' });
    const skill = claude.get('skills/demo/SKILL.md')!.toString();
    expect(skill).toContain('node "/c/grp/skills/demo/run.mjs" --self claude');
    expect(skill).toContain('see grp:withguest');
    expect(skill).toContain('claude only');
    expect(skill).not.toMatch(/codex or agy|opencode only/);
    expect(claude.get('skills/demo/scripts/run.mjs')!.toString()).toContain('{{SKILL_DIR}}');
    const codex = buildGroupFiles(b, bundle, 'codex', '/x/grp');
    expect(JSON.parse(codex.get('.codex-plugin/plugin.json')!.toString())).toMatchObject({ name: 'grp', skills: './skills/' });
    expect(buildGroupFiles(b, bundle, 'agy', '/a/grp').has('plugin.json')).toBe(true);
  });

  it("adds the group's own files for their CLI only, as they are", () => {
    const cat = JSON.parse(readFileSync(join(bundle, 'catalog.json'), 'utf8'));
    const withFiles = (files: unknown): void =>
      put(join(bundle, 'catalog.json'), JSON.stringify({ ...cat, group: { ...cat.group, files } }));
    put(join(bundle, 'hooks', 'c.json'), '{"a":"{{SKILL_DIR}}"}');
    withFiles([{ cli: 'claude', from: 'hooks/c.json', to: 'hooks/hooks.json' }]);
    const b = loadBundle(bundle);
    expect(buildGroupFiles(b, bundle, 'claude', '/g').get('hooks/hooks.json')!.toString()).toBe('{"a":"{{SKILL_DIR}}"}');
    expect(buildGroupFiles(b, bundle, 'codex', '/g').has('hooks/hooks.json')).toBe(false);
    for (const bad of [
      [{ cli: 'opencode', from: 'hooks/c.json', to: 'x' }], [{ cli: 'claude', from: '../c.json', to: 'x' }],
      [{ cli: 'claude', from: 'hooks/c.json', to: 'C:/x' }], 'x',
    ]) {
      withFiles(bad);
      expect(() => loadBundle(bundle), JSON.stringify(bad)).toThrow(/files/);
    }
    // Never over the manifest or a skill, and a missing one is an error.
    for (const f of [
      { cli: 'claude', from: 'hooks/c.json', to: '.claude-plugin/plugin.json' },
      { cli: 'claude', from: 'hooks/c.json', to: 'skills/demo/SKILL.md' },
      { cli: 'claude', from: 'hooks/none.json', to: 'x.json' },
    ]) {
      withFiles([f]);
      expect(() => buildGroupFiles(loadBundle(bundle), bundle, 'claude', '/g'), f.to).toThrow(/group/);
    }
  });

  it('the repo bundle has a session-start hook for claude and agy, each in its own shape', () => {
    const real = resolve(__dirname, '..', '..', '..', 'resources', 'skills');
    const b = loadBundle(real);
    const text = (tool: SkillTool, rel: string): string => buildGroupFiles(b, real, tool, '/g').get(rel)!.toString();
    const c = JSON.parse(text('claude', 'hooks/hooks.json')).hooks.SessionStart;
    expect(c).toHaveLength(1);
    expect(c[0].matcher).toBe('startup|clear');
    // Not async: only then does its output reach the conversation.
    expect(c[0].hooks[0]).toMatchObject({ type: 'command', command: 'cmd' });
    expect(c[0].hooks[0]).not.toHaveProperty('async');
    expect(c[0].hooks[0].args[2]).toMatch(/^if exist docs\\handoff\.md echo [\x20-\x7e]+$/);
    expect(c[0].hooks[0].args[2]).not.toMatch(/[&|<>^%"]/);
    const a = JSON.parse(text('agy', 'hooks.json'))['ai-explorer-handoff'].SessionStart[0];
    expect(a).toEqual({ type: 'command', command: 'type hooks\\handoff-start.json' });
    expect(JSON.parse(text('agy', 'hooks/handoff-start.json')).injectSteps[0].systemMessage.systemMessage).toContain('docs/handoff.md');
    expect([...buildGroupFiles(b, real, 'codex', '/g').keys()].some((k) => k.includes('hooks'))).toBe(false);
  });

  it('renders the repo bundle for every CLI', () => {
    const real = resolve(__dirname, '..', '..', '..', 'resources', 'skills');
    expect(findSkillsBundle([real])).toBe(real);
    const b = loadBundle(real);
    expect(b.group.name).toBe('ai-explorer');
    expect(b.skills.map((e) => e.name).sort()).toEqual(['cross-check', 'handoff', 'hyperv-ui-test', 'sandbox-ui-test', 'tab-schedule']);
    for (const tool of SKILL_TOOLS) {
      const dir = groupDirOf(tool, paths, b.group.name);
      const files = buildGroupFiles(b, real, tool, dir);
      for (const name of b.skills.map((e) => e.name)) {
        const skill = files.get(`skills/${name}/SKILL.md`)!.toString();
        expect(skill, `${name}/${tool}`).not.toMatch(/\{\{|<!--\s*\/?only/);
        // handoff has no scripts, so no path of its own to point at.
        if (name !== 'handoff') expect(skill).toContain(join(dir, 'skills', name).replace(/\\/g, '/'));
      }
      for (const rel of files.keys()) expect(rel).not.toMatch(/DESIGN\.md$|\.test\.mjs$/);
      expect(files.has(`skills/hyperv-ui-test/scripts/guest/UiDriver.psm1`)).toBe(true);
      expect(files.get('skills/hyperv-ui-test/SKILL.md')!.toString()).toContain('ai-explorer:sandbox-ui-test');
    }
    const codex = buildGroupFiles(b, real, 'codex', '/c').get('skills/cross-check/SKILL.md')!.toString();
    expect(codex).toContain('--self codex');
    expect(codex).toContain('escalated');
    expect(codex).not.toContain('run_in_background');
    const sched = (tool: (typeof SKILL_TOOLS)[number]): string =>
      buildGroupFiles(b, real, tool, '/g').get('skills/tab-schedule/SKILL.md')!.toString();
    expect(sched('codex')).toContain('escalated');
    expect(sched('agy')).toContain('cannot be scheduled');
    expect(sched('claude')).not.toMatch(/escalated|cannot be scheduled/);
    expect(buildGroupFiles(b, real, 'claude', '/g').has('skills/tab-schedule/scripts/tab-schedule.ps1')).toBe(true);
  });
});

describe('status', () => {
  it('starts absent everywhere and creates nothing', () => {
    const s = status('codex');
    expect(s).toMatchObject({ state: 'absent', linked: false, installedVersion: null, updateAvailable: false, modifiedFiles: [], legacy: [], cliInstalled: true });
    expect(s.dir).toBe(join(paths.home, '.agents', 'skills', 'grp'));
    expect(snap().opencodeLegacy).toBeNull();
    expect(existsSync(paths.home)).toBe(false);
  });

  it('lists the group and its skills, and a missing CLI', () => {
    const s = snap({ ...ALL, agy: false });
    expect(s.group).toMatchObject({ name: 'grp', version: '1.0.0', skills: [{ name: 'demo' }, { name: 'withguest' }] });
    expect(s.clis.agy.cliInstalled).toBe(false);
  });

  it('calls a folder of the group name without a valid marker foreign', () => {
    put(join(gdir('claude'), 'SKILL.md'), 'mine');
    expect(status('claude').state).toBe('foreign');
    put(join(gdir('claude'), SKILL_MARKER), '{"app":"ai-explorer","name":"other"}');
    expect(status('claude').state).toBe('foreign');
  });

  it('lists the old single folders: installed by 3.5.36, the user\'s own, and linked ones', () => {
    writeOldInstall(join(paths.codexDir, 'skills', 'demo'), 'demo', 'codex', { 'SKILL.md': 'old' });
    put(join(paths.home, '.agents', 'skills', 'withguest', 'SKILL.md'), 'mine');
    put(join(paths.claudeDir, 'skills', 'demo', 'SKILL.md'), 'mine');
    const target = join(root, 'elsewhere', 'withguest');
    put(join(target, 'SKILL.md'), 'linked');
    symlinkSync(target, join(paths.claudeDir, 'skills', 'withguest'), 'junction');
    expect(status('codex').legacy).toEqual([
      { skill: 'demo', dir: join(paths.codexDir, 'skills', 'demo'), kind: 'app', blocked: null },
      { skill: 'withguest', dir: join(paths.home, '.agents', 'skills', 'withguest'), kind: 'personal', blocked: null },
    ]);
    expect(status('claude').legacy).toEqual([
      { skill: 'demo', dir: join(paths.claudeDir, 'skills', 'demo'), kind: 'personal', blocked: null },
      { skill: 'withguest', dir: join(paths.claudeDir, 'skills', 'withguest'), kind: 'personal', blocked: 'linked' },
    ]);
    expect(status('agy').legacy).toEqual([]);
  });

  it('changes the stateHash when an old folder changes', () => {
    put(join(paths.claudeDir, 'skills', 'demo', 'SKILL.md'), 'mine');
    const h0 = status('claude').stateHash;
    put(join(paths.claudeDir, 'skills', 'demo', 'more.txt'), 'x');
    expect(status('claude').stateHash).not.toBe(h0);
  });
});

describe('apply', () => {
  it('installs the group with its manifest and a marker, leaving no staging and no backup', async () => {
    const r = await apply('codex');
    expect(r).toMatchObject({ ok: true, changed: true, backup: null, warnings: [] });
    expect(JSON.parse(readFileSync(join(gdir('codex'), '.codex-plugin', 'plugin.json'), 'utf8')).name).toBe('grp');
    expect(readFileSync(join(sdir('codex'), 'SKILL.md'), 'utf8')).toContain('--self codex');
    expect(existsSync(join(sdir('codex'), 'DESIGN.md'))).toBe(false);
    const marker = JSON.parse(readFileSync(join(gdir('codex'), SKILL_MARKER), 'utf8'));
    expect(marker).toMatchObject({ app: 'ai-explorer', name: 'grp', cli: 'codex', version: '1.0.0' });
    expect(Object.keys(marker.files)).toContain('skills/demo/config.json');
    expect(existsSync(stagingRootFor(groupRoot('codex', paths)))).toBe(false);
    expect(existsSync(ctx.backupDir)).toBe(false);
    expect(status('codex')).toMatchObject({ state: 'installed', installedVersion: '1.0.0', updateAvailable: false, modifiedFiles: [] });
  });

  it('puts each CLI in its own folder', async () => {
    for (const t of SKILL_TOOLS) await apply(t);
    expect(existsSync(join(paths.claudeDir, 'skills', 'grp', '.claude-plugin', 'plugin.json'))).toBe(true);
    expect(existsSync(join(paths.home, '.agents', 'skills', 'grp', '.codex-plugin', 'plugin.json'))).toBe(true);
    expect(existsSync(join(paths.geminiDir, 'config', 'plugins', 'grp', 'plugin.json'))).toBe(true);
    expect(readFileSync(join(sdir('claude'), 'SKILL.md'), 'utf8')).toContain('claude only');
    expect(readFileSync(join(sdir('agy', 'withguest'), 'scripts', 'guest', 'UiDriver.psm1'), 'utf8')).toBe('driver\n');
  });

  it('keeps staging out of every folder a CLI scans', () => {
    for (const t of SKILL_TOOLS) {
      const parts = stagingRootFor(groupRoot(t, paths)).split(/[\\/]/);
      expect(parts).not.toContain('skills');
      expect(parts).not.toContain('plugins');
    }
  });

  it('refuses a stale stateHash and writes nothing', async () => {
    expect(await applyGroup(ctx, ALL, 'claude', 'stale')).toEqual({ ok: false, error: 'changed' });
    expect(existsSync(gdir('claude'))).toBe(false);
  });

  it('refuses when the CLI is not installed', async () => {
    expect(await apply('agy', { ...ALL, agy: false })).toEqual({ ok: false, error: 'cli-missing' });
  });

  it('replaces a foreign folder after a user backup, without keeping its preserve file', async () => {
    put(join(gdir('claude'), 'SKILL.md'), 'hand made');
    put(join(gdir('claude'), 'skills', 'demo', 'config.json'), '{"mine":true}');
    const r = await apply('claude');
    expect(r.ok).toBe(true);
    const backup = (r as { backup: string }).backup;
    expect(backup).toMatch(/grp-\d{8}-\d{6}-\d{3}-user$/);
    expect(readFileSync(join(backup, 'SKILL.md'), 'utf8')).toBe('hand made');
    expect(readFileSync(join(sdir('claude'), 'config.json'), 'utf8')).toBe('{"a":1}\n');
    expect(status('claude').state).toBe('installed');
  });

  it('updates to a new version and keeps the user settings file', async () => {
    await apply('codex');
    writeFileSync(join(sdir('codex'), 'config.json'), '{"tuned":true}');
    expect(status('codex').modifiedFiles).toEqual([]);
    writeBundle('1.1.0', 'new text {{CLI}}');
    expect(status('codex')).toMatchObject({ updateAvailable: true, installedVersion: '1.0.0' });
    const r = await apply('codex');
    expect(r).toMatchObject({ ok: true, changed: true });
    // The edited config.json is the user's settings: that backup is never pruned.
    expect((r as { backup: string }).backup).toMatch(/-user$/);
    expect(readFileSync(join(sdir('codex'), 'SKILL.md'), 'utf8')).toContain('new text codex');
    expect(readFileSync(join(sdir('codex'), 'config.json'), 'utf8')).toBe('{"tuned":true}');
    expect(status('codex')).toMatchObject({ installedVersion: '1.1.0', updateAvailable: false, modifiedFiles: [] });
  });

  it('sees a content change even without a version bump', async () => {
    await apply('agy');
    writeBundle('1.0.0', 'changed body {{CLI}}');
    expect(status('agy').updateAvailable).toBe(true);
  });

  it('reports changed, deleted and added files, and restores them on apply', async () => {
    await apply('claude');
    const h0 = status('claude').stateHash;
    writeFileSync(join(sdir('claude'), 'SKILL.md'), 'edited');
    rmSync(join(sdir('claude'), 'scripts', 'run.mjs'));
    put(join(gdir('claude'), 'notes.txt'), 'mine');
    const s = status('claude');
    expect(s.stateHash).not.toBe(h0);
    expect(s.modifiedFiles).toEqual(expect.arrayContaining([
      { path: 'skills/demo/SKILL.md', kind: 'changed' },
      { path: 'skills/demo/scripts/run.mjs', kind: 'deleted' },
      { path: 'notes.txt', kind: 'added' },
    ]));
    expect(s.modifiedFiles).toHaveLength(3);
    const r = await apply('claude');
    expect((r as { backup: string }).backup).toMatch(/-user$/);
    expect(status('claude').modifiedFiles).toEqual([]);
    expect(existsSync(join(gdir('claude'), 'notes.txt'))).toBe(false);
  });

  it('does nothing when already up to date', async () => {
    await apply('claude');
    expect(await apply('claude')).toEqual({ ok: true, changed: false, backup: null, warnings: [] });
    expect(existsSync(ctx.backupDir)).toBe(false);
  });

  it('keeps the newest plain backups and every user backup', async () => {
    put(join(gdir('claude'), 'SKILL.md'), 'hand made');
    await apply('claude');
    for (let i = 0; i < SKILL_BACKUP_KEEP + 3; i++) {
      writeBundle(`2.0.${i}`);
      await apply('claude');
    }
    const names = readdirSync(join(ctx.backupDir, 'claude'));
    expect(names.filter((n) => n.endsWith('-user'))).toHaveLength(1);
    expect(names.filter((n) => !n.endsWith('-user'))).toHaveLength(SKILL_BACKUP_KEEP);
    // 14 applies in a row: ~0.6s alone, but over 15s in a full run on a CI runner.
  }, 90_000);
});

describe('old single folders', () => {
  it('moves them to the backups when the group is applied: the user\'s own as -user', async () => {
    const oldApp = join(paths.codexDir, 'skills', 'demo');
    const mine = join(paths.home, '.agents', 'skills', 'withguest');
    writeOldInstall(oldApp, 'demo', 'codex', { 'SKILL.md': 'old', 'config.json': '{"a":1}\n' });
    put(join(mine, 'SKILL.md'), 'mine');
    const r = await apply('codex');
    expect(r).toMatchObject({ ok: true, changed: true, warnings: [] });
    expect(existsSync(oldApp)).toBe(false);
    expect(existsSync(mine)).toBe(false);
    const names = readdirSync(join(ctx.backupDir, 'codex')).sort();
    expect(names.some((n) => /^demo-\d{8}-\d{6}-\d{3}$/.test(n))).toBe(true);
    const userCopy = names.find((n) => /^withguest-.*-user$/.test(n))!;
    expect(readFileSync(join(ctx.backupDir, 'codex', userCopy, 'SKILL.md'), 'utf8')).toBe('mine');
    expect(status('codex')).toMatchObject({ state: 'installed', legacy: [] });
    expect(existsSync(stagingRootFor(join(paths.codexDir, 'skills')))).toBe(false);
    expect(existsSync(stagingRootFor(join(paths.home, '.agents', 'skills')))).toBe(false);
  });

  it('marks an old app copy whose settings were tuned as the user\'s', async () => {
    const oldApp = join(paths.claudeDir, 'skills', 'demo');
    writeOldInstall(oldApp, 'demo', 'claude', { 'SKILL.md': 'old', 'config.json': '{"a":1}\n' });
    writeFileSync(join(oldApp, 'config.json'), '{"tuned":true}');
    await apply('claude');
    expect(readdirSync(join(ctx.backupDir, 'claude')).some((n) => /^demo-.*-user$/.test(n))).toBe(true);
  });

  it('clears an old folder that appears after the group is up to date', async () => {
    await apply('claude');
    put(join(paths.claudeDir, 'skills', 'demo', 'SKILL.md'), 'mine');
    expect(status('claude')).toMatchObject({ updateAvailable: false, legacy: [{ skill: 'demo', kind: 'personal' }] });
    expect(await apply('claude')).toMatchObject({ ok: true, changed: true, backup: null, warnings: [] });
    expect(existsSync(join(paths.claudeDir, 'skills', 'demo'))).toBe(false);
  });

  it('leaves a linked old folder alone and still applies the group', async () => {
    const target = join(root, 'elsewhere', 'demo');
    put(join(target, 'SKILL.md'), 'precious');
    mkdirSync(join(paths.claudeDir, 'skills'), { recursive: true });
    symlinkSync(target, join(paths.claudeDir, 'skills', 'demo'), 'junction');
    expect(await apply('claude')).toMatchObject({ ok: true, warnings: [] });
    expect(readFileSync(join(paths.claudeDir, 'skills', 'demo', 'SKILL.md'), 'utf8')).toBe('precious');
    expect(status('claude').legacy).toEqual([expect.objectContaining({ skill: 'demo', blocked: 'linked' })]);
  });

  it('keeps the group applied and warns when an old folder cannot be moved', async () => {
    const mine = join(paths.claudeDir, 'skills', 'demo');
    put(join(mine, 'SKILL.md'), 'mine');
    ctx.rename = (from, to) => {
      if (from === mine) throw Object.assign(new Error('locked'), { code: 'EINVAL' });
      renameSync(from, to);
    };
    const r = await apply('claude');
    expect(r).toMatchObject({ ok: true, changed: true });
    expect((r as { warnings: string[] }).warnings).toEqual([expect.stringContaining(mine)]);
    expect(readFileSync(join(mine, 'SKILL.md'), 'utf8')).toBe('mine');
    expect(status('claude').state).toBe('installed');
  });

  it('does not touch the old folders on remove', async () => {
    await apply('claude');
    put(join(paths.claudeDir, 'skills', 'demo', 'SKILL.md'), 'mine');
    expect(await remove('claude')).toMatchObject({ ok: true });
    expect(readFileSync(join(paths.claudeDir, 'skills', 'demo', 'SKILL.md'), 'utf8')).toBe('mine');
  });
});

describe('OpenCode cleanup', () => {
  it('offers only what 3.5.36 installed, and backs it up before removing it', async () => {
    const old = join(paths.opencodeDir, 'skills', 'demo');
    writeOldInstall(old, 'demo', 'opencode', { 'SKILL.md': 'old' });
    put(join(paths.opencodeDir, 'skills', 'withguest', 'SKILL.md'), 'the user\'s own opencode skill');
    const s = snap().opencodeLegacy!;
    expect(s.folders).toEqual([{ skill: 'demo', dir: old, kind: 'app', blocked: null }]);
    expect(await cleanupOpencode(ctx, 'stale')).toEqual({ ok: false, error: 'changed' });
    expect(await cleanupOpencode(ctx, s.stateHash)).toMatchObject({ ok: true, changed: true, warnings: [] });
    expect(existsSync(old)).toBe(false);
    expect(readdirSync(join(ctx.backupDir, 'opencode')).some((n) => /^demo-/.test(n))).toBe(true);
    expect(existsSync(join(paths.opencodeDir, 'skills', 'withguest', 'SKILL.md'))).toBe(true);
    expect(snap().opencodeLegacy).toBeNull();
  });
});

describe('links', () => {
  it('leaves a junctioned group folder alone', async () => {
    const target = join(root, 'elsewhere', 'grp');
    put(join(target, 'SKILL.md'), 'precious');
    mkdirSync(groupRoot('claude', paths), { recursive: true });
    symlinkSync(target, gdir('claude'), 'junction');
    expect(status('claude')).toMatchObject({ state: 'foreign', linked: true });
    expect(await apply('claude')).toEqual({ ok: false, error: 'linked' });
    expect(await remove('claude')).toEqual({ ok: false, error: 'linked' });
    expect(readFileSync(join(target, 'SKILL.md'), 'utf8')).toBe('precious');
  });

  it('leaves an installed group alone once a junction is put inside it', async () => {
    await apply('codex');
    const target = join(root, 'elsewhere', 'data');
    put(join(target, 'keep.txt'), 'precious');
    symlinkSync(target, join(sdir('codex'), 'data'), 'junction');
    expect(status('codex')).toMatchObject({ state: 'installed', linked: true });
    expect(await apply('codex')).toEqual({ ok: false, error: 'linked' });
    expect(await remove('codex')).toEqual({ ok: false, error: 'linked' });
    expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('precious');
  });
});

describe('folder swap failures', () => {
  it('keeps the old folder when it cannot be moved away', async () => {
    await apply('claude');
    writeBundle('3.0.0');
    const dir = gdir('claude');
    ctx.rename = (from) => {
      if (from === dir) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      renameSync(from, dir);
    };
    expect(await apply('claude')).toMatchObject({ ok: false, error: 'busy' });
    expect(status('claude').installedVersion).toBe('1.0.0');
    expect(existsSync(stagingRootFor(groupRoot('claude', paths)))).toBe(false);
  });

  it('puts the old folder back when the new one cannot be moved in', async () => {
    await apply('claude');
    writeBundle('3.0.0');
    const dir = gdir('claude');
    ctx.rename = (from, to) => {
      if (to === dir && /[\\/]new$/.test(from)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      renameSync(from, to);
    };
    expect(await apply('claude')).toMatchObject({ ok: false, error: 'busy' });
    expect(readFileSync(join(sdir('claude'), 'SKILL.md'), 'utf8')).toContain('--self claude');
    expect(status('claude').installedVersion).toBe('1.0.0');
  });

  it('keeps the moved-aside folder and names it when even putting it back fails', async () => {
    await apply('claude');
    writeBundle('3.0.0');
    const dir = gdir('claude');
    ctx.rename = (from, to) => {
      if (to === dir) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      renameSync(from, to);
    };
    const r = await apply('claude');
    expect(r).toMatchObject({ ok: false, error: 'io' });
    const oldDir = /이전 내용은 (.+?[\\/]old)/.exec((r as { message: string }).message)?.[1];
    expect(oldDir).toBeTruthy();
    // The only live copy is the moved-aside folder: it stays, with its content,
    // and the backup copy was made before the swap.
    expect(readFileSync(join(oldDir!, 'skills', 'demo', 'SKILL.md'), 'utf8')).toContain('--self claude');
    expect(readdirSync(join(ctx.backupDir, 'claude')).length).toBe(1);
    // A later operation in the same staging folder does not clear it either.
    delete ctx.rename;
    put(join(paths.claudeDir, 'skills', 'demo', 'SKILL.md'), 'mine');
    expect(await apply('claude')).toMatchObject({ ok: true });
    expect(existsSync(join(oldDir!, 'skills', 'demo', 'SKILL.md'))).toBe(true);
  });
});

describe('review fixes', () => {
  it('keeps the old folder when a file is saved into it while a rename is retried', async () => {
    await apply('claude');
    writeBundle('3.0.0');
    const dir = gdir('claude');
    let first = true;
    ctx.rename = (from, to) => {
      if (from === dir && first) {
        first = false;
        writeFileSync(join(sdir('claude'), 'SKILL.md'), 'saved by an editor meanwhile');
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      renameSync(from, to);
    };
    expect(await apply('claude')).toEqual({ ok: false, error: 'changed' });
    expect(readFileSync(join(sdir('claude'), 'SKILL.md'), 'utf8')).toBe('saved by an editor meanwhile');
    expect(existsSync(ctx.backupDir)).toBe(false);
    expect(existsSync(stagingRootFor(groupRoot('claude', paths)))).toBe(false);
  });

  it('marks a removal backup as the user\'s when only the settings file was edited', async () => {
    await apply('codex');
    writeFileSync(join(sdir('codex'), 'config.json'), '{"tuned":true}');
    expect(status('codex').modifiedFiles).toEqual([]);
    expect(((await remove('codex')) as { backup: string }).backup).toMatch(/-user$/);
  });

  it('never clears what another operation left in the staging folder', async () => {
    const leftover = join(stagingRootFor(groupRoot('agy', paths)), 'op-20260101-000000-000-aaaaaa', 'old');
    put(join(leftover, 'SKILL.md'), 'only copy');
    await apply('agy');
    await remove('agy');
    expect(readFileSync(join(leftover, 'SKILL.md'), 'utf8')).toBe('only copy');
  });

  it('leaves a folder alone when it could not be fully looked at', async () => {
    mkdirSync(gdir('agy'), { recursive: true });
    for (let i = 0; i <= 5000; i++) writeFileSync(join(gdir('agy'), `f${i}.txt`), '');
    expect(status('agy')).toMatchObject({ state: 'foreign', incomplete: true });
    expect(await apply('agy')).toEqual({ ok: false, error: 'incomplete' });
  });

  it('does not install where the path would break shell commands', async () => {
    ctx.paths = { ...paths, claudeDir: join(root, 'a$b', '.claude') };
    paths = ctx.paths;
    expect(status('claude').notes).toContain('unsafe-path');
    expect(await apply('claude')).toEqual({ ok: false, error: 'unsafe-path' });
    expect(existsSync(gdir('claude'))).toBe(false);
  });

  it('does not read a big file to hash it, and counts it as added', async () => {
    await apply('claude');
    writeFileSync(join(gdir('claude'), 'big.log'), Buffer.alloc(5 * 1024 * 1024));
    expect(status('claude').modifiedFiles).toEqual([{ path: 'big.log', kind: 'added' }]);
  });
});

describe('remove', () => {
  it('removes an installed group after a backup', async () => {
    await apply('agy');
    const r = await remove('agy');
    expect(r).toMatchObject({ ok: true, changed: true });
    expect(existsSync(gdir('agy'))).toBe(false);
    expect(existsSync(join((r as { backup: string }).backup, 'plugin.json'))).toBe(true);
    expect(existsSync(stagingRootFor(groupRoot('agy', paths)))).toBe(false);
    expect(status('agy').state).toBe('absent');
  });

  it('never removes a foreign folder', async () => {
    put(join(gdir('codex'), 'SKILL.md'), 'mine');
    expect(await remove('codex')).toEqual({ ok: false, error: 'not-installed' });
    expect(readFileSync(join(gdir('codex'), 'SKILL.md'), 'utf8')).toBe('mine');
  });

  it('works while the CLI is not installed', async () => {
    await apply('codex');
    const st = status('codex', { ...ALL, codex: false });
    expect((await removeGroup(ctx, 'codex', st.stateHash)).ok).toBe(true);
  });
});
