import type { ProjectFolder, ProjectFolderGroup } from '../../shared/api.js';
import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { isAbsolute, join, normalize, relative, sep } from 'node:path';
export type { ProjectFolder, ProjectFolderGroup } from '../../shared/api.js';

/**
 * Project folders the app created: `<dataPath>/<tool>/<name>`. Listed per
 * tool so the user can review and delete old ones themselves — the app
 * itself never deletes anything here.
 */

/** dataPath children that hold app data, not project folders. */
const RESERVED = new Set(['sessions', 'terminal_logs', 'usage_logs', 'usage_probe_logs']);

/** Entries walked per project before giving up (node_modules etc.). The
 *  numbers are for "is this worth keeping" at a glance, not exact totals. */
export const WALK_CAP = 5_000;

async function measure(dir: string): Promise<Omit<ProjectFolder, 'name' | 'path'>> {
  let files = 0;
  let bytes = 0;
  let lastModified = 0;
  let seen = 0;
  try { lastModified = (await stat(dir)).mtimeMs; } catch { /* raced */ }
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop() as string;
    let ents: Dirent[];
    try { ents = await readdir(cur, { withFileTypes: true }); } catch { continue; }
    const truncated = seen + ents.length > WALK_CAP;
    if (truncated) ents = ents.slice(0, WALK_CAP - seen);
    seen += ents.length;
    const fileStats: Array<Promise<void>> = [];
    for (const e of ents) {
      const p = join(cur, e.name);
      // Junctions/symlinks are not followed: they point outside the project.
      if (e.isDirectory()) { stack.push(p); continue; }
      files++;
      if (!e.isFile()) continue;
      fileStats.push(stat(p).then((st) => {
        bytes += st.size;
        lastModified = Math.max(lastModified, st.mtimeMs);
      }, () => { /* raced */ }));
    }
    await Promise.all(fileStats);
    if (truncated) return { files, bytes, lastModified, truncated: true };
  }
  return { files, bytes, lastModified, truncated: false };
}

async function subdirs(dir: string): Promise<string[]> {
  try {
    const ents = await readdir(dir, { withFileTypes: true });
    return ents.filter((e) => e.isDirectory()).map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
  } catch { return []; }
}

export async function scanProjectFolders(root: string): Promise<ProjectFolderGroup[]> {
  const groups: ProjectFolderGroup[] = [];
  for (const tool of await subdirs(root)) {
    if (RESERVED.has(tool)) continue;
    const toolDir = join(root, tool);
    const folders = await Promise.all((await subdirs(toolDir)).map(async (name) => {
      const path = join(toolDir, name);
      return { name, path, ...(await measure(path)) };
    }));
    if (folders.length > 0) groups.push({ tool, folders });
  }
  return groups;
}

/** True when `target` is a project folder (`<root>/<tool>/<name>`), so the
 *  open endpoint can't be pointed anywhere else. */
export function isProjectFolder(root: string, target: string): boolean {
  if (!isAbsolute(target)) return false;
  const rel = relative(normalize(root), normalize(target));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
  const parts = rel.split(sep).filter(Boolean);
  return parts.length === 2 && !RESERVED.has(parts[0] as string);
}
