import type { SkillModifiedFile as ModifiedFile, SkillState, SkillsSnapshot as SkillsSnapshotDto } from '../../shared/api.js';
import type { RulesPaths, RulesTool } from './agentRules.js';
export type { SkillState, SkillNote, SkillModifiedFile as ModifiedFile, SkillLegacyFolder as LegacyFolder, SkillGroupCliStatus as GroupCliStatus } from '../../shared/api.js';

/** Shared types and limits of the skills group (see skills.ts for the overview). */

/** The CLIs the group is installed into. OpenCode has no skill namespaces:
 *  only what 3.5.36 put there can be cleaned up. */
export type SkillTool = Exclude<RulesTool, 'opencode'>;
export const SKILL_TOOLS: readonly SkillTool[] = ['claude', 'codex', 'agy'];

export const SKILL_MARKER = '.ai-explorer-skill.json';
/** Plain backups (app content the user never edited) kept per (CLI, folder
 *  name). Backups holding the user's own content are never pruned. */
export const SKILL_BACKUP_KEEP = 10;
/** Files looked at per folder — the group is a few dozen. A folder with more
 *  is not fully known, so the app leaves it alone. */
export const MAX_WALK = 5000;
/** Files read for hashing (the daemon runs on Electron's main thread): one
 *  file up to 4 MB, 32 MB per folder. Larger ones count as changed — the
 *  app's own files are a few KB. */
export const MAX_HASH_BYTES = 4 * 1024 * 1024;
export const MAX_HASH_TOTAL = 32 * 1024 * 1024;

export interface GroupInfo {
  name: string;
  version: string;
  title: string;
  description: string;
}

export interface CatalogEntry {
  name: string;
  title: string;
  description: string;
  /** Files the user may tune (cross-check config.json): kept on update,
   *  never reported as modified. */
  preserve?: string[];
  /** Bundle files not installed (design notes, tests). `*` = one path
   *  segment, `**` = any depth. */
  exclude?: string[];
  /** Folders from elsewhere in the bundle copied into this skill. */
  include?: { from: string; to: string }[];
}

/** A file of the group itself (not of a skill) for one CLI: its hooks. */
export interface GroupFile { cli: SkillTool; from: string; to: string }

export interface SkillBundle { group: GroupInfo; skills: CatalogEntry[]; groupFiles: GroupFile[] }

export class SkillBundleError extends Error {
  constructor(message: string) { super(message); this.name = 'SkillBundleError'; }
}

// ─── Status ─────────────────────────────────────────────────────────────────

/** The whole answer but where the backups go (the route adds that). */
export type SkillsSnapshot = Required<Pick<SkillsSnapshotDto, 'group' | 'clis' | 'opencodeLegacy'>>;

export interface SkillsContext {
  bundleDir: string;
  paths: RulesPaths;
  backupDir: string;
  now?: () => Date;
  /** Test seam for the folder swap. */
  rename?: (from: string, to: string) => void;
}

export interface Marker {
  app: 'ai-explorer';
  name: string;
  cli: string;
  version: string;
  contentHash: string;
  files: Record<string, string>;
  installedAt: string;
}

/** A folder the app looks after: the group folder, or a skill's old single
 *  folder (marker name = the skill, cli = where 3.5.36 put it). */
export interface Unit { name: string; cli: string; preserve: string[] }

export interface Inspected {
  dir: string;
  state: SkillState;
  linked: boolean;
  incomplete: boolean;
  installedVersion: string | null;
  modifiedFiles: ModifiedFile[];
  markerVersion: string | null;
  markerContentHash: string | null;
  stateHash: string;
}

export type SkillOpError =
  | 'changed' | 'cli-missing' | 'linked' | 'incomplete' | 'unsafe-path'
  | 'not-installed' | 'busy' | 'bundle' | 'io';
export type SkillOpResult =
  | { ok: true; changed: boolean; backup: string | null; warnings: string[] }
  | { ok: false; error: SkillOpError; message?: string };
