import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RulesPaths, RulesTool } from './agentRules.js';
import {
  SKILL_TOOLS, SkillBundleError, type CatalogEntry, type GroupFile, type GroupInfo, type SkillBundle, type SkillTool,
} from './skillsTypes.js';

/** Bundle loading and the folders each CLI keeps the group in (see skills.ts). */

const STAGING = '.aie-skill-staging';

export const isRelPath = (p: unknown): p is string =>
  typeof p === 'string' && p.length > 0 && !p.startsWith('/') && !p.includes('\\') && !/^[a-zA-Z]:/.test(p)
  && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
const NAME = /^[a-z0-9-]{1,64}$/;

export function loadBundle(bundleDir: string): SkillBundle {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(join(bundleDir, 'catalog.json'), 'utf8')); } catch (err) {
    throw new SkillBundleError(`catalog.json을 읽지 못했습니다: ${(err as Error).message}`);
  }
  const g = (raw as { group?: Record<string, unknown> }).group;
  if (!g || typeof g !== 'object') throw new SkillBundleError('catalog.json에 group이 없습니다');
  if (typeof g['name'] !== 'string' || !NAME.test(g['name'])) throw new SkillBundleError(`잘못된 묶음 이름: ${String(g['name'])}`);
  for (const k of ['version', 'title', 'description']) {
    if (typeof g[k] !== 'string') throw new SkillBundleError(`group: ${k}가 없습니다`);
  }
  const group: GroupInfo = {
    name: g['name'], version: g['version'] as string, title: g['title'] as string, description: g['description'] as string,
  };
  const files = g['files'] ?? [];
  if (!Array.isArray(files) || !files.every((f: { cli?: unknown; from?: unknown; to?: unknown }) =>
    (SKILL_TOOLS as readonly unknown[]).includes(f?.cli) && isRelPath(f?.from) && isRelPath(f?.to))) {
    throw new SkillBundleError('group: files 형식이 잘못되었습니다');
  }
  const groupFiles = (files as GroupFile[]).map(({ cli, from, to }) => ({ cli, from, to }));
  const list = (raw as { skills?: unknown }).skills;
  if (!Array.isArray(list) || list.length === 0) throw new SkillBundleError('catalog.json에 skills 목록이 없습니다');
  const seen = new Set<string>();
  const skills = list.map((e: Record<string, unknown>) => {
    const name = e['name'];
    if (typeof name !== 'string' || !NAME.test(name)) throw new SkillBundleError(`잘못된 스킬 이름: ${String(name)}`);
    // An old single folder of the same name as the group would be the group.
    if (name === group.name) throw new SkillBundleError(`스킬 이름이 묶음 이름과 같습니다: ${name}`);
    if (seen.has(name)) throw new SkillBundleError(`스킬 이름이 두 번 나옵니다: ${name}`);
    seen.add(name);
    for (const k of ['title', 'description']) {
      if (typeof e[k] !== 'string') throw new SkillBundleError(`${name}: ${k}가 없습니다`);
    }
    const strList = (k: string): string[] | undefined => {
      const v = e[k];
      if (v === undefined) return undefined;
      if (!Array.isArray(v) || !v.every(isRelPath)) throw new SkillBundleError(`${name}: ${k} 형식이 잘못되었습니다`);
      return v as string[];
    };
    const include = e['include'];
    if (include !== undefined && (!Array.isArray(include)
      || !include.every((i: { from?: unknown; to?: unknown }) => isRelPath(i?.from) && isRelPath(i?.to)))) {
      throw new SkillBundleError(`${name}: include 형식이 잘못되었습니다`);
    }
    const out: CatalogEntry = { name, title: e['title'] as string, description: e['description'] as string };
    const preserve = strList('preserve');
    const exclude = strList('exclude');
    if (preserve) out.preserve = preserve;
    if (exclude) out.exclude = exclude;
    if (include) out.include = include as { from: string; to: string }[];
    return out;
  });
  return { group, skills, groupFiles };
}

/** The bundled skills: next to the packaged app (extraResources), else the
 *  repo's resources/skills when running from source or a dev build. */
export function findSkillsBundle(extra: string[] = []): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const candidates = [
    ...extra,
    ...(resourcesPath ? [join(resourcesPath, 'skills')] : []),
    // src/daemon/util (tsx) and build/electron/main (bundle) are both three
    // levels below the repo root.
    join(here, '..', '..', '..', 'resources', 'skills'),
    join(process.cwd(), 'resources', 'skills'),
  ];
  return candidates.find((p) => existsSync(join(p, 'catalog.json'))) ?? null;
}

/** The folder each CLI's group folder sits in (checked 2026-12-06: Claude
 *  Code 2.1.336, codex-cli 0.174.0, agy 1.5.25). */
export function groupRoot(tool: SkillTool, paths: RulesPaths): string {
  switch (tool) {
    // A skills-dir plugin: auto-loaded as <name>@skills-dir.
    case 'claude': return join(paths.claudeDir, 'skills');
    // Codex scans ~/.agents/skills recursively and names the skills under a
    // folder with a plugin manifest <manifest name>:<skill>. ~/.codex/skills
    // is being phased out.
    case 'codex': return join(paths.home, '.agents', 'skills');
    case 'agy': return join(paths.geminiDir, 'config', 'plugins');
  }
}
export const groupDirOf = (tool: SkillTool, paths: RulesPaths, group: string): string => join(groupRoot(tool, paths), group);

/** Where 3.5.36 installed each skill, and where a skill of the same name
 *  answers next to the group's: those folders are moved to the backups when
 *  the group is applied. */
export function legacyDirsFor(tool: RulesTool, paths: RulesPaths, skill: string): string[] {
  switch (tool) {
    case 'claude': return [join(paths.claudeDir, 'skills', skill)];
    case 'codex': return [join(paths.codexDir, 'skills', skill), join(paths.home, '.agents', 'skills', skill)];
    case 'agy': return [join(paths.geminiDir, 'config', 'skills', skill)];
    case 'opencode': return [join(paths.opencodeDir, 'skills', skill)];
  }
}

/** Staging sits next to the skills folder, never inside it (CLIs scan skill
 *  folders recursively), on the same volume as the real folder so the swap
 *  is a rename. */
export function stagingRootFor(root: string): string {
  let real = root;
  try { real = realpathSync(root); } catch { /* not created yet */ }
  return join(dirname(real), STAGING);
}
