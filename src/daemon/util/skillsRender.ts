import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RULES_TOOLS, type RulesTool } from './agentRules.js';
import {
  MAX_WALK, SKILL_MARKER, SkillBundleError,
  type CatalogEntry, type GroupInfo, type SkillBundle, type SkillTool,
} from './skillsTypes.js';

/** Templates and the files built from the bundle for a CLI (see skills.ts). */

export const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

/** Where each CLI's manifest goes inside the group folder. */
const MANIFEST: Record<SkillTool, string> = {
  claude: '.claude-plugin/plugin.json',
  codex: '.codex-plugin/plugin.json',
  agy: 'plugin.json',
};

function manifestFor(tool: SkillTool, g: GroupInfo): Buffer {
  const m: Record<string, unknown> = { name: g.name, version: g.version, description: g.description };
  if (tool === 'codex') m['skills'] = './skills/';
  return Buffer.from(`${JSON.stringify(m, null, 2)}\n`, 'utf8');
}

const ONLY_OPEN = /^<!-- only:([a-z,]+) -->$/;
const ONLY_CLOSE = '<!-- /only -->';

export interface TemplateVars { skillDir: string; cli: RulesTool; group: string }

/**
 * `.md` files are templates: `{{SKILL_DIR}}` → the installed folder (forward
 * slashes), `{{CLI}}` → the CLI name, `{{GROUP}}` → the group's name (for
 * naming a sibling skill, `{{GROUP}}:sandbox-ui-test`), and lines between
 * `<!-- only:codex,agy -->` and `<!-- /only -->` (each on its own line) stay
 * only for the CLIs listed. Anything left unresolved is an error, so a broken
 * template never reaches a CLI.
 */
export function renderTemplate(text: string, vars: TemplateVars, file = 'SKILL.md'): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let open: { tools: string[]; line: number } | null = null;
  lines.forEach((line, i) => {
    const t = line.trim();
    const m = ONLY_OPEN.exec(t);
    if (m) {
      if (open) throw new SkillBundleError(`${file}:${i + 1}: only 블록 안에 only 블록이 있습니다`);
      const tools = m[1]!.split(',');
      for (const x of tools) {
        if (!(RULES_TOOLS as readonly string[]).includes(x)) throw new SkillBundleError(`${file}:${i + 1}: 알 수 없는 CLI ${x}`);
      }
      open = { tools, line: i + 1 };
      return;
    }
    if (t === ONLY_CLOSE) {
      if (!open) throw new SkillBundleError(`${file}:${i + 1}: 여는 only 없이 닫았습니다`);
      open = null;
      return;
    }
    if (/<!--\s*\/?only\b/.test(line)) throw new SkillBundleError(`${file}:${i + 1}: only 표시는 한 줄에 단독으로 써야 합니다`);
    if (open && !open.tools.includes(vars.cli)) return;
    out.push(line);
  });
  if (open) throw new SkillBundleError(`${file}:${(open as { line: number }).line}: only 블록이 닫히지 않았습니다`);
  const dir = vars.skillDir.replace(/\\/g, '/');
  // Function replacements: a string replacement would expand $&, $' … found
  // in a path.
  const result = out.join('\n')
    .replace(/\{\{SKILL_DIR\}\}/g, () => dir)
    .replace(/\{\{CLI\}\}/g, () => vars.cli)
    .replace(/\{\{GROUP\}\}/g, () => vars.group);
  const left = /\{\{[A-Z_]+\}\}/.exec(result);
  if (left) throw new SkillBundleError(`${file}: 바꾸지 못한 ${left[0]}`);
  return result;
}

function globToRegExp(p: string): RegExp {
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === '*') {
      if (p[i + 1] === '*') { re += '.*'; i++; } else re += '[^/]*';
    } else re += c.replace(/[.+?^${}()|[\]\\]/g, (s) => `\\${s}`);
  }
  return new RegExp(`^${re}$`);
}

export interface WalkEntry { rel: string; kind: 'file' | 'link' | 'other'; size: number; mtimeMs: number }

/** Files under `dir` (relative, '/'-separated, sorted). Links are listed,
 *  never followed. `incomplete`: too many entries, or something could not be
 *  read — what was not seen might be a link or a changed file. */
export function walk(dir: string): { entries: WalkEntry[]; incomplete: boolean } {
  const entries: WalkEntry[] = [];
  let incomplete = false;
  const visit = (abs: string, rel: string): void => {
    let names: string[];
    try { names = readdirSync(abs).sort(); } catch { incomplete = true; return; }
    for (const n of names) {
      if (entries.length >= MAX_WALK) { incomplete = true; return; }
      const a = join(abs, n);
      const r = rel ? `${rel}/${n}` : n;
      let st;
      try { st = lstatSync(a); } catch { incomplete = true; continue; }
      if (st.isSymbolicLink()) entries.push({ rel: r, kind: 'link', size: 0, mtimeMs: st.mtimeMs });
      else if (st.isDirectory()) visit(a, r);
      else entries.push({ rel: r, kind: st.isFile() ? 'file' : 'other', size: st.size, mtimeMs: st.mtimeMs });
    }
  };
  visit(dir, '');
  return { entries, incomplete };
}

export const absOf = (dir: string, rel: string): string => join(dir, ...rel.split('/'));

/** One skill's files for a CLI: relative path → bytes. */
export function buildSkillFiles(entry: CatalogEntry, bundleDir: string, vars: TemplateVars): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const exclude = (entry.exclude ?? []).map(globToRegExp);
  const add = (srcDir: string, prefix: string): void => {
    const { entries, incomplete } = walk(srcDir);
    if (incomplete) throw new SkillBundleError(`${entry.name}: 파일이 너무 많거나 읽지 못한 파일이 있습니다`);
    if (entries.length === 0) throw new SkillBundleError(`${entry.name}: ${prefix || '스킬'} 폴더가 비었거나 없습니다`);
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.rel}` : e.rel;
      if (rel === SKILL_MARKER || exclude.some((r) => r.test(rel))) continue;
      if (e.kind !== 'file') throw new SkillBundleError(`${entry.name}: ${rel}은(는) 일반 파일이 아닙니다`);
      if (files.has(rel)) throw new SkillBundleError(`${entry.name}: ${rel}이(가) 두 번 들어갑니다`);
      let data = readFileSync(absOf(srcDir, e.rel));
      if (/\.md$/i.test(rel)) data = Buffer.from(renderTemplate(data.toString('utf8'), vars, `${entry.name}/${rel}`), 'utf8');
      files.set(rel, data);
    }
  };
  add(join(bundleDir, entry.name), '');
  for (const inc of entry.include ?? []) add(absOf(bundleDir, inc.from), inc.to);
  if (!files.has('SKILL.md')) throw new SkillBundleError(`${entry.name}: SKILL.md가 없습니다`);
  return files;
}

/** The group folder's files for a CLI: the manifest, the group's own files
 *  for it (hooks, copied as they are) and skills/<name>/…. */
export function buildGroupFiles(bundle: SkillBundle, bundleDir: string, tool: SkillTool, groupDir: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>([[MANIFEST[tool], manifestFor(tool, bundle.group)]]);
  for (const f of bundle.groupFiles) {
    if (f.cli !== tool) continue;
    if (files.has(f.to) || f.to.startsWith('skills/')) throw new SkillBundleError(`group: ${f.to}에는 묶음 파일을 둘 수 없습니다`);
    try { files.set(f.to, readFileSync(absOf(bundleDir, f.from))); } catch {
      throw new SkillBundleError(`group: ${f.from}을(를) 읽지 못했습니다`);
    }
  }
  for (const entry of bundle.skills) {
    const skillDir = join(groupDir, 'skills', entry.name);
    for (const [rel, data] of buildSkillFiles(entry, bundleDir, { skillDir, cli: tool, group: bundle.group.name })) {
      files.set(`skills/${entry.name}/${rel}`, data);
    }
  }
  return files;
}

export const groupPreserve = (bundle: SkillBundle): string[] =>
  bundle.skills.flatMap((e) => (e.preserve ?? []).map((p) => `skills/${e.name}/${p}`));

/** Fingerprint of the app's content, preserve files left out. */
export function contentHashOf(files: Map<string, Buffer>, preserve: string[] = []): string {
  const lines = [...files.keys()].filter((r) => !preserve.includes(r)).sort()
    .map((r) => `${r}\0${sha(files.get(r)!)}\n`);
  return sha(lines.join(''));
}
