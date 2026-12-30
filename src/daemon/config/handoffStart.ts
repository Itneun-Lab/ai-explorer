/**
 * Reading docs/handoff.md at the start of a conversation (the bundled
 * `handoff` skill). Claude and Antigravity do it with a session-start hook
 * that comes with the skills group (resources/skills/hooks). Codex runs a hook
 * only after the user reviewed and trusted it (measured with 0.180.0: one
 * passed with `-c` is skipped), so a codex tab gets the same sentence as
 * `developer_instructions` for that launch — only when the skill is
 * installed for codex, and never in place of the user's own instructions.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RulesPaths } from '../util/agentRules.js';
import { groupDirOf } from '../util/skillsBundle.js';

/** Goes inside double quotes on a cmd.exe line: ASCII, no quotes, no `%`. */
export const CODEX_HANDOFF_INSTRUCTIONS =
  'Before your first reply in a conversation, check whether docs/handoff.md exists in the current folder, and if it does, read all of it: it holds the notes and open tasks left by earlier sessions. Then keep it as the ai-explorer:handoff skill says.';

/** config.toml text sets a top-level `developer_instructions`. */
export function hasDeveloperInstructions(toml: string): boolean {
  for (const line of toml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) return false; // the first table ends the top level
    if (/^\s*["']?developer_instructions["']?\s*=/.test(line)) return true;
  }
  return false;
}

/** Whether a codex tab gets the sentence. `replaced`: the launch replaces the
 *  user's developer_instructions anyway (the Korean option), so theirs are
 *  no reason to leave it out. */
export function codexReadsHandoff(paths: RulesPaths, replaced: boolean): boolean {
  if (!existsSync(join(groupDirOf('codex', paths, 'ai-explorer'), 'skills', 'handoff', 'SKILL.md'))) return false;
  if (replaced) return true;
  try {
    return !hasDeveloperInstructions(readFileSync(join(paths.codexDir, 'config.toml'), 'utf8'));
  } catch (e) {
    // No file: nothing of theirs. Unreadable: theirs may be there.
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
}
