/**
 * Repair `~/.claude.json` when Claude Code's concurrent writes leave a trailing
 * JSON fragment after the valid object. Truncates the file to the last valid
 * prefix (via JSON.parse position error), preserving a timestamped backup.
 *
 * Why this is needed:
 *   Claude Code's CLI rewrites ~/.claude.json on startup with no file lock.
 *   When several `claude` processes start concurrently (e.g. AI Explorer's
 *   auto-restore spawning a bunch of sessions at once), the writes race and
 *   the slower writer's tail bytes get left behind after the faster writer's
 *   closing `}`. Subsequent Claude Code launches then refuse to load.
 *
 * Usage:
 *   npm run repair:claude-json            # repair if corrupted, else no-op
 *   npm run repair:claude-json -- --path <file>   # custom path
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

function parseArgs(): { path: string } {
  const args = process.argv.slice(2);
  let path = join(homedir(), '.claude.json');
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--path' && args[i + 1]) { path = args[i + 1]!; i++; }
    else if (args[i] === '-h' || args[i] === '--help') {
      console.log('Usage: tsx scripts/repair-claude-json.ts [--path <file>]');
      process.exit(0);
    }
  }
  return { path };
}

function main(): void {
  const { path } = parseArgs();
  if (!existsSync(path)) {
    console.error(`not found: ${path}`);
    process.exit(1);
  }
  const text = readFileSync(path, 'utf8');
  console.log(`path: ${path}`);
  console.log(`size: ${text.length} bytes`);

  // Quick path: already valid → nothing to do.
  try { JSON.parse(text); console.log('valid: nothing to repair.'); return; }
  catch (e) {
    const msg = (e as Error).message;
    console.log(`invalid: ${msg}`);
    const m = msg.match(/position (\d+)/);
    if (!m) {
      console.error('cannot extract error position from message — giving up.');
      console.error('Inspect the file manually.');
      process.exit(2);
    }
    const pos = Number.parseInt(m[1]!, 10);
    const candidate = text.slice(0, pos).trimEnd();

    // Confirm the truncated prefix parses.
    try { JSON.parse(candidate); }
    catch (e2) {
      console.error(`truncated prefix is still invalid: ${(e2 as Error).message}`);
      console.error('Repair failed — original file untouched.');
      process.exit(3);
    }

    const backup = `${path}.bak-corrupt-${Date.now()}`;
    writeFileSync(backup, text, 'utf8');
    writeFileSync(path, candidate, 'utf8');
    console.log(`backup written to: ${backup}`);
    console.log(`truncated: ${text.length} -> ${candidate.length} bytes`);
    console.log('done.');
  }
}

main();
