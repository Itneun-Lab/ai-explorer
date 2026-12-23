import { randomBytes } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync,
} from 'node:fs';
import { cp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { RulesTool } from './agentRules.js';
import { groupRoot, loadBundle, stagingRootFor } from './skillsBundle.js';
import { groupView, opencodeViews, UNSAFE_PATH, inspectDir, type LegacyView } from './skillsInspect.js';
import { absOf, buildGroupFiles, buildSkillFiles, contentHashOf, sha } from './skillsRender.js';
import {
  SKILL_BACKUP_KEEP, SKILL_MARKER,
  type Inspected, type Marker, type SkillBundle, type SkillOpError, type SkillOpResult, type SkillsContext, type SkillTool, type Unit,
} from './skillsTypes.js';

/** Apply / remove / backup. Every operation goes through the one `serialize`
 *  queue below, so two clicks never write the same folder (see skills.ts). */

let queue: Promise<unknown> = Promise.resolve();
/** One operation at a time, so two clicks never write the same folder. */
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

const stampOf = (d: Date): string => {
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Rename with a few retries: on Windows a virus scanner or an indexer can
 *  hold a file for a moment. */
async function renameRetry(rename: (a: string, b: string) => void, from: string, to: string): Promise<Error | null> {
  for (let i = 0; ; i++) {
    try { rename(from, to); return null; } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY', 'EEXIST'].includes(code)) return err as Error;
      await sleep(150);
    }
  }
}

/** Each operation works in its own folder under the staging root, so one
 *  operation never clears what another left behind (a folder that could not
 *  be put back stays there for the user). The root goes once it is empty. */
function makeOpDir(root: string, now: Date): { staging: string; op: string } {
  mkdirSync(root, { recursive: true });
  const staging = stagingRootFor(root);
  const op = join(staging, `op-${stampOf(now)}-${randomBytes(3).toString('hex')}`);
  mkdirSync(op, { recursive: true });
  return { staging, op };
}
async function dropOpDir(staging: string, op: string): Promise<void> {
  try { await rm(op, { recursive: true, force: true }); } catch { /* left for the user */ }
  try { rmdirSync(staging); } catch { /* not empty: another operation's leftovers */ }
}

/** Copy the folder into backups/skills/<cli>/. Copies holding the user's own
 *  content get a '-user' suffix and are never pruned. */
async function backupCopy(ctx: SkillsContext, cli: string, name: string, from: string, userContent: boolean, now: Date): Promise<string> {
  const base = join(ctx.backupDir, cli);
  mkdirSync(base, { recursive: true });
  const stem = `${name}-${stampOf(now)}`;
  const tail = userContent ? '-user' : '';
  let dest = join(base, `${stem}${tail}`);
  for (let n = 2; existsSync(dest); n++) dest = join(base, `${stem}-${n}${tail}`);
  await cp(from, dest, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
  return dest;
}

async function pruneBackups(ctx: SkillsContext, cli: string, name: string): Promise<void> {
  const base = join(ctx.backupDir, cli);
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, (s) => `\\${s}`);
  const plain = new RegExp(`^${esc}-\\d{8}-\\d{6}-\\d{3}(-\\d+)?$`);
  let names: string[];
  try { names = readdirSync(base).filter((n) => plain.test(n)).sort(); } catch { return; }
  for (const old of names.slice(0, Math.max(0, names.length - SKILL_BACKUP_KEEP))) {
    try { await rm(join(base, old), { recursive: true, force: true }); } catch { /* keep it */ }
  }
}

/** A preserve file (cross-check config.json) that differs from the app's
 *  copy is the user's settings: its backup must never be pruned. */
function preserveEdited(preserve: string[], dir: string, bundled: Map<string, Buffer> | null): boolean {
  for (const p of preserve) {
    let mine: Buffer;
    try { mine = readFileSync(absOf(dir, p)); } catch { continue; }
    const app = bundled?.get(p);
    if (!app || !app.equals(mine)) return true;
  }
  return false;
}

const busyMessage = (err: Error): string =>
  `스킬 폴더를 바꾸지 못했습니다(${(err as NodeJS.ErrnoException).code ?? err.message}). 이 스킬을 쓰는 CLI 탭을 닫고 다시 시도하세요.`;
const stuckMessage = (oldDir: string, backup: string | null): string =>
  `스킬 폴더를 원래 자리로 되돌리지 못했습니다. 이전 내용은 ${oldDir}${backup ? `와 백업 ${backup}` : ''}에 있습니다.`;

type Refusal = { ok: false; error: SkillOpError; message?: string };

/**
 * Move the current folder aside, then make sure what moved is what the screen
 * saw (an editor may have saved a file while a rename was being retried), and
 * only then copy it to the backups. On any problem the folder goes back.
 */
async function moveAsideAndBackup(
  ctx: SkillsContext, unit: Unit, backupCli: string, cur: Inspected, oldDir: string,
  userContent: (moved: string) => boolean, now: Date,
): Promise<{ backup: string } | Refusal> {
  const rename = ctx.rename ?? renameSync;
  const e1 = await renameRetry(rename, cur.dir, oldDir);
  if (e1) return { ok: false, error: 'busy', message: busyMessage(e1) };
  const putBack = async (): Promise<Refusal | null> => {
    const back = await renameRetry(rename, oldDir, cur.dir);
    return back ? { ok: false, error: 'io', message: stuckMessage(oldDir, null) } : null;
  };
  if (inspectDir(unit, oldDir).stateHash !== cur.stateHash) {
    return (await putBack()) ?? { ok: false, error: 'changed' };
  }
  try {
    return { backup: await backupCopy(ctx, backupCli, unit.name, oldDir, userContent(oldDir), now) };
  } catch (err) {
    return (await putBack()) ?? { ok: false, error: 'io', message: `백업하지 못해 바꾸지 않았습니다: ${(err as Error).message}` };
  }
}

/** Back up a folder and take it away (its own staging, next to it). */
async function backupAndRemove(
  ctx: SkillsContext, unit: Unit, backupCli: string, cur: Inspected, userContent: (moved: string) => boolean, now: Date,
): Promise<{ ok: true; backup: string } | Refusal> {
  let opDirs: { staging: string; op: string } | null = null;
  try {
    opDirs = makeOpDir(dirname(cur.dir), now);
    const { staging, op } = opDirs;
    const oldDir = join(op, 'old');
    const moved = await moveAsideAndBackup(ctx, unit, backupCli, cur, oldDir, userContent, now);
    if ('ok' in moved) {
      // The folder is back in place unless the message says otherwise.
      if (moved.error !== 'io' || !existsSync(oldDir)) await dropOpDir(staging, op);
      return moved;
    }
    await dropOpDir(staging, op);
    await pruneBackups(ctx, backupCli, unit.name);
    return { ok: true, backup: moved.backup };
  } catch (err) {
    // Nothing was moved yet when this throws (the moves report, not throw).
    if (opDirs && !existsSync(join(opDirs.op, 'old'))) await dropOpDir(opDirs.staging, opDirs.op);
    return { ok: false, error: 'io', message: (err as Error).message };
  }
}

/** Move the old single folders to the backups, one at a time. A failure
 *  leaves that folder in place and comes back as a warning: the group is
 *  already in place, and a duplicate for a while does no harm. */
async function clearLegacy(ctx: SkillsContext, bundle: SkillBundle, views: LegacyView[], now: Date): Promise<string[]> {
  const warnings: string[] = [];
  for (const v of views) {
    if (v.folder.blocked) continue;
    const entry = bundle.skills.find((s) => s.name === v.folder.skill)!;
    let bundled: Map<string, Buffer> | null = null;
    try {
      bundled = buildSkillFiles(entry, ctx.bundleDir, { skillDir: v.folder.dir, cli: v.unit.cli as RulesTool, group: bundle.group.name });
    } catch { /* unknown → counts as edited */ }
    const r = await backupAndRemove(ctx, v.unit, v.unit.cli, v.ins,
      (d) => v.folder.kind === 'personal' || v.ins.modifiedFiles.length > 0 || preserveEdited(v.unit.preserve, d, bundled), now);
    if (!r.ok) {
      const why = r.error === 'changed' ? '그 사이 바뀌어 그대로 두었습니다' : (r.message ?? r.error);
      warnings.push(`${v.folder.dir}: ${why}`);
    }
  }
  return warnings;
}

function bundleOf(ctx: SkillsContext): SkillBundle | Refusal {
  try { return loadBundle(ctx.bundleDir); } catch (err) {
    return { ok: false, error: 'bundle', message: (err as Error).message };
  }
}

/** Install, update or replace the group for a CLI, and move the skills' old
 *  single folders there to the backups. `stateHash` is what the screen saw;
 *  any change since refuses with 'changed'. */
export function applyGroup(
  ctx: SkillsContext, installed: Record<SkillTool, boolean>, tool: SkillTool, stateHash: string,
): Promise<SkillOpResult> {
  return serialize(async () => {
    const bundle = bundleOf(ctx);
    if ('ok' in bundle) return bundle;
    const view = groupView(bundle, tool, ctx.paths);
    const cur = view.ins;
    if (view.stateHash !== stateHash) return { ok: false, error: 'changed' };
    if (!installed[tool]) return { ok: false, error: 'cli-missing' };
    if (cur.linked) return { ok: false, error: 'linked' };
    if (cur.incomplete) return { ok: false, error: 'incomplete' };
    if (UNSAFE_PATH.test(cur.dir)) return { ok: false, error: 'unsafe-path' };

    let files: Map<string, Buffer>;
    try { files = buildGroupFiles(bundle, ctx.bundleDir, tool, cur.dir); } catch (err) {
      return { ok: false, error: 'bundle', message: (err as Error).message };
    }
    const bundled = new Map(files);
    const contentHash = contentHashOf(files, view.unit.preserve);
    const upToDate = cur.state === 'installed' && cur.markerVersion === bundle.group.version
      && cur.markerContentHash === contentHash && cur.modifiedFiles.length === 0;
    const legacyToClear = view.legacy.filter((l) => !l.folder.blocked);
    if (upToDate && legacyToClear.length === 0) return { ok: true, changed: false, backup: null, warnings: [] };
    const now = (ctx.now ?? (() => new Date()))();

    let backup: string | null = null;
    if (!upToDate) {
      // The user's settings survive an update. A foreign folder's file of the
      // same name has an unknown shape, so a replace starts clean (the backup
      // keeps it). A change made meanwhile is caught by the check after the move.
      if (cur.state === 'installed') {
        for (const p of view.unit.preserve) {
          const abs = absOf(cur.dir, p);
          try { if (lstatSync(abs).isFile()) files.set(p, readFileSync(abs)); } catch { /* absent → bundle copy */ }
        }
      }
      const marker: Marker = {
        app: 'ai-explorer', name: bundle.group.name, cli: tool, version: bundle.group.version, contentHash,
        files: Object.fromEntries([...files].map(([r, b]) => [r, sha(b)])),
        installedAt: now.toISOString(),
      };
      files.set(SKILL_MARKER, Buffer.from(`${JSON.stringify(marker, null, 2)}\n`, 'utf8'));

      const rename = ctx.rename ?? renameSync;
      let opDirs: { staging: string; op: string } | null = null;
      try {
        opDirs = makeOpDir(groupRoot(tool, ctx.paths), now);
        const { staging, op } = opDirs;
        const newDir = join(op, 'new');
        for (const [rel, buf] of files) {
          const abs = absOf(newDir, rel);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, buf);
        }
        const oldDir = join(op, 'old');
        if (cur.state !== 'absent') {
          const moved = await moveAsideAndBackup(ctx, view.unit, tool, cur, oldDir,
            (d) => cur.state === 'foreign' || cur.modifiedFiles.length > 0 || preserveEdited(view.unit.preserve, d, bundled), now);
          if ('ok' in moved) {
            // The folder is back in place unless the message says otherwise.
            if (moved.error !== 'io' || !existsSync(oldDir)) await dropOpDir(staging, op);
            return moved;
          }
          backup = moved.backup;
        }
        const e2 = await renameRetry(rename, newDir, cur.dir);
        if (e2) {
          if (cur.state !== 'absent' && await renameRetry(rename, oldDir, cur.dir)) {
            return { ok: false, error: 'io', message: stuckMessage(oldDir, backup) };
          }
          await dropOpDir(staging, op);
          return { ok: false, error: 'busy', message: busyMessage(e2) };
        }
        await dropOpDir(staging, op);
        await pruneBackups(ctx, tool, bundle.group.name);
      } catch (err) {
        // Nothing was moved yet when this throws (the moves report, not throw).
        if (opDirs && !existsSync(join(opDirs.op, 'old'))) await dropOpDir(opDirs.staging, opDirs.op);
        return { ok: false, error: 'io', message: (err as Error).message };
      }
    }
    const warnings = await clearLegacy(ctx, bundle, view.legacy, now);
    return { ok: true, changed: true, backup, warnings };
  });
}

/** Remove the group folder the app installed (marker present), after a
 *  backup. The old single folders are not touched. */
export function removeGroup(ctx: SkillsContext, tool: SkillTool, stateHash: string): Promise<SkillOpResult> {
  return serialize(async () => {
    const bundle = bundleOf(ctx);
    if ('ok' in bundle) return bundle;
    const view = groupView(bundle, tool, ctx.paths);
    const cur = view.ins;
    if (view.stateHash !== stateHash) return { ok: false, error: 'changed' };
    if (cur.linked) return { ok: false, error: 'linked' };
    if (cur.incomplete) return { ok: false, error: 'incomplete' };
    if (cur.state !== 'installed') return { ok: false, error: 'not-installed' };
    let bundled: Map<string, Buffer> | null = null;
    try { bundled = buildGroupFiles(bundle, ctx.bundleDir, tool, cur.dir); } catch { /* unknown → counts as edited */ }
    const now = (ctx.now ?? (() => new Date()))();
    const r = await backupAndRemove(ctx, view.unit, tool, cur,
      (d) => cur.modifiedFiles.length > 0 || preserveEdited(view.unit.preserve, d, bundled), now);
    return r.ok ? { ok: true, changed: true, backup: r.backup, warnings: [] } : r;
  });
}

/** Back up and remove what 3.5.36 installed for OpenCode. */
export function cleanupOpencode(ctx: SkillsContext, stateHash: string): Promise<SkillOpResult> {
  return serialize(async () => {
    const bundle = bundleOf(ctx);
    if ('ok' in bundle) return bundle;
    const { views, stateHash: now0 } = opencodeViews(bundle, ctx.paths);
    if (now0 !== stateHash) return { ok: false, error: 'changed' };
    if (!views.some((v) => !v.folder.blocked)) return { ok: false, error: 'not-installed' };
    const warnings = await clearLegacy(ctx, bundle, views, (ctx.now ?? (() => new Date()))());
    return { ok: true, changed: true, backup: null, warnings };
  });
}
