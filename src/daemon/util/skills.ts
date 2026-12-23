import { loadBundle } from './skillsBundle.js';
import { groupView, opencodeViews, UNSAFE_PATH } from './skillsInspect.js';
import { buildGroupFiles, contentHashOf } from './skillsRender.js';
import { SKILL_TOOLS, type GroupCliStatus, type SkillsContext, type SkillsSnapshot, type SkillTool } from './skillsTypes.js';

/**
 * Settings › 스킬: install the skills bundled with the app (resources/skills)
 * as one group — `ai-explorer` — into each CLI, adapted to that CLI. The CLIs
 * show them as `ai-explorer:cross-check` (a plugin folder: Claude Code's
 * skills-dir plugin, Codex's manifest folder under ~/.agents/skills,
 * Antigravity's plugins folder). The group is applied, updated and removed
 * as a whole.
 *
 * Nothing happens until the user presses a button, and the user's own files
 * are handled carefully:
 *  - a folder of the group's name that the app did not write (no marker
 *    file) is 'foreign' and is only replaced after the user confirms, with a
 *    copy kept in the app's backup folder;
 *  - the skills' old single folders (installed by 3.5.36, or the user's own
 *    skills of the same name) would answer next to the group's, so applying
 *    the group moves them to the backups too — listed in the confirm dialog
 *    and part of the stateHash;
 *  - a folder that is, or contains, a symlink / junction is never touched
 *    (removing or moving it could reach files somewhere else);
 *  - every write goes to a staging folder first and is swapped in with two
 *    renames, rolled back when the second one fails;
 *  - the client never sends a path: it names a CLI, and the paths are
 *    derived here (same rule as agentRules.ts);
 *  - each request carries the stateHash the screen was drawn from, and the
 *    operation is refused when anything it would touch changed since.
 *
 * The code is split by duty and this file re-exports it, so callers import
 * from here: skillsTypes (shared types, limits), skillsBundle (bundle loading,
 * folders per CLI), skillsRender (templates, files built for a CLI),
 * skillsInspect (looking at the folders on disk), skillsOps (apply / remove /
 * backup, with the one serialize queue). This file keeps the status snapshot.
 */

// The public surface as before the split; MAX_*, Marker, Unit and Inspected
// stay internal to the skills* modules.
export {
  SKILL_TOOLS, SKILL_MARKER, SKILL_BACKUP_KEEP, SkillBundleError,
  type SkillTool, type GroupInfo, type CatalogEntry, type SkillBundle,
  type SkillState, type SkillNote, type ModifiedFile, type LegacyFolder,
  type GroupCliStatus, type SkillsSnapshot, type SkillsContext,
  type SkillOpError, type SkillOpResult,
} from './skillsTypes.js';
export { loadBundle, findSkillsBundle, groupRoot, groupDirOf, stagingRootFor } from './skillsBundle.js';
export { renderTemplate, buildSkillFiles, buildGroupFiles, type TemplateVars } from './skillsRender.js';
export { applyGroup, removeGroup, cleanupOpencode } from './skillsOps.js';

export function listSkills(ctx: SkillsContext, installed: Record<SkillTool, boolean>): SkillsSnapshot {
  const bundle = loadBundle(ctx.bundleDir);
  let error: string | undefined;
  // A neutral folder: the check is about the bundle, not this PC's paths.
  try { buildGroupFiles(bundle, ctx.bundleDir, 'claude', `/skills/${bundle.group.name}`); } catch (err) {
    error = (err as Error).message;
  }
  const clis = Object.fromEntries(SKILL_TOOLS.map((tool) => {
    const v = groupView(bundle, tool, ctx.paths);
    let updateAvailable = false;
    if (v.ins.state === 'installed') {
      updateAvailable = v.ins.markerVersion !== bundle.group.version;
      try {
        const hash = contentHashOf(buildGroupFiles(bundle, ctx.bundleDir, tool, v.ins.dir), v.unit.preserve);
        updateAvailable ||= v.ins.markerContentHash !== hash;
      } catch (err) {
        error ??= (err as Error).message;
      }
    }
    const status: GroupCliStatus = {
      cliInstalled: installed[tool],
      state: v.ins.state,
      linked: v.ins.linked,
      incomplete: v.ins.incomplete,
      installedVersion: v.ins.installedVersion,
      updateAvailable,
      modifiedFiles: v.ins.modifiedFiles,
      notes: UNSAFE_PATH.test(v.ins.dir) ? ['unsafe-path'] : [],
      dir: v.ins.dir,
      legacy: v.legacy.map((l) => l.folder),
      stateHash: v.stateHash,
    };
    return [tool, status];
  })) as Record<SkillTool, GroupCliStatus>;
  const oc = opencodeViews(bundle, ctx.paths);
  return {
    group: {
      ...bundle.group,
      skills: bundle.skills.map((s) => ({ name: s.name, title: s.title, description: s.description })),
      ...(error ? { error } : {}),
    },
    clis,
    opencodeLegacy: oc.views.length ? { folders: oc.views.map((v) => v.folder), stateHash: oc.stateHash } : null,
  };
}
