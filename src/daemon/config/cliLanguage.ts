/**
 * "한국어로 답하기" launch assets (Settings › CLI 설정), written only when a
 * Claude tab is about to start with the option on — never at startup, and
 * never into the user's own ~/.claude (the files live under the app's root and
 * are handed to claude per launch: `--settings`, `--plugin-dir`).
 *
 *  - `claude-korean.json`: `{"language":"korean"}` (the `language` setting).
 *  - `claude-korean-plugin`: a plugin whose hooks add a short reminder after a
 *    summary (SessionStart compact/resume) and on every prompt. Hooks sit in a
 *    plugin, not in `--settings`, so they only ever add to the user's own.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface KoreanAssets {
  claudeSettings: string;
  claudePlugin: string;
}

/** Characters that would break or chain a `cmd /k` line. */
const UNSAFE_PATH = /["%&|<>^\r\n]/;

/** ASCII only, and none of `$`, backtick, `!`, `%`, quotes: the hook command
 *  runs in Git Bash or PowerShell alike. */
export const CLAUDE_REMINDER =
  'AI Explorer setting: write every user-visible message in Korean - answers, progress notes, questions and tool descriptions - also after a summary. Keep code, commands, paths and error text as they are.';

export const CODEX_INSTRUCTIONS =
  'Always write user-visible messages in Korean - answers, progress notes and questions. Keep code, commands, paths and error text as they are.';

const json = (v: unknown): string => JSON.stringify(v, null, 2) + '\n';

function hooksJson(): string {
  const hook = [{ type: 'command', command: `echo "${CLAUDE_REMINDER}"` }];
  return json({
    description: 'AI Explorer: answer in Korean',
    hooks: {
      SessionStart: [
        { matcher: 'compact', hooks: hook },
        { matcher: 'resume', hooks: hook },
      ],
      UserPromptSubmit: [{ hooks: hook }],
    },
  });
}

function writeIfDifferent(path: string, content: string): void {
  try {
    if (readFileSync(path, 'utf8') === content) return;
  } catch { /* missing: write it */ }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content, { encoding: 'utf8' });
  renameSync(tmp, path);
}

let warned = false;
function warnOnce(why: string): void {
  if (warned) return;
  warned = true;
  console.warn(`[cliLanguage] Korean option skipped: ${why}`);
}

export function ensureKoreanAssets(root: string): KoreanAssets | null {
  const dir = join(root, 'cli-language');
  const claudeSettings = join(dir, 'claude-korean.json');
  const claudePlugin = join(dir, 'claude-korean-plugin');
  if (UNSAFE_PATH.test(claudeSettings) || UNSAFE_PATH.test(claudePlugin)) {
    warnOnce('the data folder path has a character that is unsafe on a command line');
    return null;
  }
  try {
    writeIfDifferent(claudeSettings, json({ language: 'korean' }));
    writeIfDifferent(
      join(claudePlugin, '.claude-plugin', 'plugin.json'),
      json({ name: 'ai-explorer-korean', version: '1.0.0', description: 'AI Explorer: answer in Korean' }),
    );
    writeIfDifferent(join(claudePlugin, 'hooks', 'hooks.json'), hooksJson());
  } catch (e) {
    warnOnce(e instanceof Error ? e.message : String(e));
    return null;
  }
  return { claudeSettings, claudePlugin };
}
