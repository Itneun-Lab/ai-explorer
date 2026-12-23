import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { RulesPaths, RulesTool } from './agentRules.js';
import { groupDirOf, legacyDirsFor } from './skillsBundle.js';
import { absOf, groupPreserve, sha, walk } from './skillsRender.js';
import {
  MAX_HASH_BYTES, MAX_HASH_TOTAL, SKILL_MARKER,
  type Inspected, type LegacyFolder, type Marker, type ModifiedFile, type SkillBundle, type SkillTool, type Unit,
} from './skillsTypes.js';

/** Looking at the folders on disk: what is installed, what changed (see skills.ts). */

export function parseMarker(raw: string, unit: Unit): Marker | null {
  let m: Partial<Marker>;
  try { m = JSON.parse(raw) as Partial<Marker>; } catch { return null; }
  if (!m || m.app !== 'ai-explorer' || m.name !== unit.name || m.cli !== unit.cli) return null;
  if (typeof m.version !== 'string' || typeof m.contentHash !== 'string') return null;
  if (!m.files || typeof m.files !== 'object' || !Object.values(m.files).every((v) => typeof v === 'string')) return null;
  return m as Marker;
}

export const UNSAFE_PATH = /[$`"]/;

/** State of the folder at `dir`. The stateHash does not depend on the
 *  folder's own path, so a folder moved aside can be checked against it. */
export function inspectDir(unit: Unit, dir: string): Inspected {
  const base = { dir, installedVersion: null, modifiedFiles: [], markerVersion: null, markerContentHash: null, incomplete: false };
  let st;
  try { st = lstatSync(dir); } catch {
    return { ...base, state: 'absent', linked: false, stateHash: sha('absent') };
  }
  if (st.isSymbolicLink()) {
    let target = '';
    try { target = readlinkSync(dir); } catch { /* unreadable link */ }
    return { ...base, state: 'foreign', linked: true, stateHash: sha(JSON.stringify(['link', target])) };
  }
  if (!st.isDirectory()) {
    return { ...base, state: 'foreign', linked: false, stateHash: sha(JSON.stringify(['file', st.size, st.mtimeMs])) };
  }
  const { entries, incomplete } = walk(dir);
  const linked = entries.some((e) => e.kind !== 'file');
  const markerEntry = entries.find((e) => e.rel === SKILL_MARKER && e.kind === 'file');
  let markerRaw: string | null = null;
  let marker: Marker | null = null;
  if (markerEntry) {
    try { markerRaw = readFileSync(join(dir, SKILL_MARKER), 'utf8'); } catch { /* unreadable */ }
    if (markerRaw !== null) marker = parseMarker(markerRaw, unit);
  }
  if (!marker) {
    const fp = entries.map((e) => [e.rel, e.kind, e.size, e.mtimeMs]);
    return { ...base, state: 'foreign', linked, incomplete, stateHash: sha(JSON.stringify(['foreign', fp, incomplete])) };
  }
  const preserve = new Set(unit.preserve);
  const modifiedFiles: ModifiedFile[] = [];
  const seen = new Set<string>();
  const fp: unknown[] = [];
  let budget = MAX_HASH_TOTAL;
  for (const e of entries) {
    if (e.rel === SKILL_MARKER) continue;
    seen.add(e.rel);
    if (e.kind !== 'file') {
      fp.push([e.rel, e.kind, e.mtimeMs]);
      modifiedFiles.push({ path: e.rel, kind: marker.files[e.rel] !== undefined ? 'changed' : 'added' });
      continue;
    }
    // Too big to read here: fingerprint by size and time; it is not one of
    // the app's files, so it counts as changed / added.
    let h = `big:${e.size}:${e.mtimeMs}`;
    if (e.size <= MAX_HASH_BYTES && e.size <= budget) {
      budget -= e.size;
      try { h = sha(readFileSync(absOf(dir, e.rel))); } catch { h = 'unreadable'; }
    }
    fp.push([e.rel, h]);
    if (preserve.has(e.rel)) continue;
    const want = marker.files[e.rel];
    if (want === undefined) modifiedFiles.push({ path: e.rel, kind: 'added' });
    else if (want !== h) modifiedFiles.push({ path: e.rel, kind: 'changed' });
  }
  for (const rel of Object.keys(marker.files)) {
    if (!seen.has(rel) && !preserve.has(rel)) modifiedFiles.push({ path: rel, kind: 'deleted' });
  }
  return {
    dir, state: 'installed', linked, incomplete, installedVersion: marker.version, modifiedFiles,
    markerVersion: marker.version, markerContentHash: marker.contentHash,
    stateHash: sha(JSON.stringify(['installed', markerRaw, fp, incomplete])),
  };
}

export interface LegacyView { folder: LegacyFolder; unit: Unit; ins: Inspected }

export function legacyViews(bundle: SkillBundle, tool: RulesTool, paths: RulesPaths): LegacyView[] {
  const out: LegacyView[] = [];
  for (const entry of bundle.skills) {
    for (const dir of legacyDirsFor(tool, paths, entry.name)) {
      const unit: Unit = { name: entry.name, cli: tool, preserve: entry.preserve ?? [] };
      const ins = inspectDir(unit, dir);
      if (ins.state === 'absent') continue;
      const blocked = ins.linked ? 'linked' : ins.incomplete ? 'incomplete' : null;
      out.push({ folder: { skill: entry.name, dir, kind: ins.state === 'installed' ? 'app' : 'personal', blocked }, unit, ins });
    }
  }
  return out;
}

export const legacyHash = (views: LegacyView[]): unknown => views.map((v) => [v.folder.dir, v.ins.stateHash]);

export interface GroupView { unit: Unit; ins: Inspected; legacy: LegacyView[]; stateHash: string }

export function groupView(bundle: SkillBundle, tool: SkillTool, paths: RulesPaths): GroupView {
  const unit: Unit = { name: bundle.group.name, cli: tool, preserve: groupPreserve(bundle) };
  const ins = inspectDir(unit, groupDirOf(tool, paths, bundle.group.name));
  const legacy = legacyViews(bundle, tool, paths);
  return { unit, ins, legacy, stateHash: sha(JSON.stringify(['group', ins.stateHash, legacyHash(legacy)])) };
}

/** OpenCode: only folders 3.5.36 wrote (marker) are offered for cleanup; the
 *  user's own OpenCode skills are not the app's business. */
export function opencodeViews(bundle: SkillBundle, paths: RulesPaths): { views: LegacyView[]; stateHash: string } {
  const views = legacyViews(bundle, 'opencode', paths).filter((v) => v.folder.kind === 'app');
  return { views, stateHash: sha(JSON.stringify(['opencode', legacyHash(views)])) };
}
