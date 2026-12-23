import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Watches `~/.claude.json` for corruption caused by concurrent writes from
 * multiple `claude` CLI instances and auto-repairs it.
 *
 * Why this exists:
 *   The Claude Code CLI rewrites its global ~/.claude.json on virtually every
 *   command (numStartups, tipsHistory, lastSessionModified, prompt counters…)
 *   without a file lock. When AI Explorer is running ~7 claude sessions in
 *   parallel, two writes can race and the slower writer leaves its tail bytes
 *   sitting after the faster writer's closing `}` — producing JSON that
 *   parses fine up to a point and then has trailing garbage.
 *
 * What it does:
 *   - Watches the file with fs.watch.
 *   - On change, tries JSON.parse.
 *   - If parse fails with "Unexpected non-whitespace character after JSON at
 *     position N", truncates to position N (the valid prefix) — only after a
 *     backup of the damaged file was written under
 *     ~/.claude/ai-explorer-repair-backups/, only if the file still holds
 *     what was read (a claude writing in between wins), and by replacing the
 *     whole file at once (temp file + rename), never by rewriting it in place.
 *     The temp file is written before that last comparison, so a claude
 *     save can slip in only between one read and the rename.
 *   - Debounces so multiple rapid events collapse into one repair.
 *   - Skips reentrancy: our own write fires a 'change' event but the file is
 *     already valid then, so the next check is a no-op.
 *
 * This is a workaround for a Claude Code bug we don't own; if Claude Code
 * adds file locking, the watcher becomes a silent no-op and can be removed.
 */

const DEBOUNCE_MS = 250;
const DEFAULT_BACKUP_DIR = join(homedir(), '.claude', 'ai-explorer-repair-backups');
/** A replace that hits a file another program holds open is retried. */
const BUSY_RETRIES = 4;
const BUSY_RETRY_MS = 200;
/** No second repair this soon after one. */
const REPAIR_PAUSE_MS = 1500;

export interface ClaudeJsonWatcher {
  stop(): void;
}

export type RepairOutcome =
  | 'valid'        // parses: nothing to do
  | 'unrepairable' // not the trailing-fragment damage this fixes
  | 'no-backup'    // the damaged file couldn't be backed up: left alone
  | 'changed'      // rewritten since it was read: left to the next check
  | 'busy'         // held open by another program: try again shortly
  | 'failed'
  | 'repaired';

export interface RepairOptions {
  backupDir?: string;
  log?: (msg: string) => void;
  /** Reads the file (test seam). */
  read?: (path: string) => string;
  now?: () => number;
  /** Damaged contents already backed up (hash → backup file): a retry of
   *  the same damage (file busy) doesn't write another copy while that one
   *  is still there. */
  backedUp?: Map<string, string>;
}

/** Held open by another program (claude writing it): worth another try. */
function busy(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

/** One check-and-repair of `path`. Never throws. */
export function repairClaudeJsonOnce(path: string, opts: RepairOptions = {}): RepairOutcome {
  const log = opts.log ?? (() => {});
  const read = opts.read ?? ((p: string) => readFileSync(p, 'utf8'));
  let text: string;
  try { text = read(path); } catch (err) { return busy(err) ? 'busy' : 'failed'; }

  try { JSON.parse(text); return 'valid'; } catch (e) {
    const message = (e as Error).message;
    const positionMatch = message.match(/position (\d+)/);
    if (!positionMatch) {
      log(`unrecognised parse error (no position): ${message} — leaving file alone`);
      return 'unrepairable';
    }
    const pos = Number.parseInt(positionMatch[1]!, 10);
    const candidate = text.slice(0, pos).trimEnd();
    // Verify the truncated prefix actually parses; otherwise we'd corrupt
    // further.
    try { JSON.parse(candidate); } catch (e2) {
      log(`truncated prefix still invalid (${(e2 as Error).message}) — leaving file alone`);
      return 'unrepairable';
    }

    // The cut-off tail is someone's data: no backup, no repair.
    const backupDir = opts.backupDir ?? DEFAULT_BACKUP_DIR;
    const hash = createHash('sha256').update(text).digest('hex');
    const saved = opts.backedUp?.get(hash);
    // A backup someone has since deleted doesn't count.
    if (saved === undefined || !existsSync(saved)) {
      const backup = join(backupDir, `claude-json-${(opts.now ?? Date.now)()}.corrupt`);
      try {
        mkdirSync(backupDir, { recursive: true });
        writeFileSync(backup, text, 'utf8');
      } catch (err) {
        log(`could not back up the damaged file (${(err as Error).message}) — leaving it alone`);
        return 'no-backup';
      }
      if (opts.backedUp) {
        if (opts.backedUp.size >= 32) opts.backedUp.clear();
        opts.backedUp.set(hash, backup);
      }
    }

    // The replacement is ready before the last look, so that a claude saving
    // meanwhile can only slip in between that look and the rename.
    const tmp = `${path}.aie-repair-tmp`;
    const dropTmp = (): void => { try { rmSync(tmp, { force: true }); } catch { /* best effort */ } };
    try {
      writeFileSync(tmp, candidate, 'utf8');
    } catch (err) {
      dropTmp();
      if (busy(err)) return 'busy';
      log(`repair write failed: ${(err as Error).message}`);
      return 'failed';
    }

    // A claude may have rewritten the file while we looked at it (and may
    // have fixed it): only replace exactly what was read.
    let current: string;
    try { current = read(path); } catch (err) { dropTmp(); return busy(err) ? 'busy' : 'failed'; }
    if (current !== text) { dropTmp(); return 'changed'; }

    try {
      renameSync(tmp, path);
    } catch (err) {
      dropTmp();
      if (busy(err)) return 'busy';
      log(`repair write failed: ${(err as Error).message}`);
      return 'failed';
    }
    log(`repaired: truncated ${text.length} → ${candidate.length} bytes (trailing ${text.length - pos} bytes of fragment removed)`);
    return 'repaired';
  }
}

export function startClaudeJsonWatcher(opts?: { path?: string; backupDir?: string; log?: (msg: string) => void }): ClaudeJsonWatcher {
  const path = opts?.path ?? join(homedir(), '.claude.json');
  const log = opts?.log ?? ((msg) => console.error(`[claude-json-watcher] ${msg}`));
  const repairOpts: RepairOptions = {
    log, backedUp: new Map<string, string>(), ...(opts?.backupDir ? { backupDir: opts.backupDir } : {}),
  };

  let watcher: FSWatcher | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let lastRepairAt = 0;
  let stopped = false;

  function check(attempt = 0): void {
    if (stopped || !existsSync(path)) return;
    // Avoid repair loops: right after a repair, look again once the pause
    // is over instead of now (a change in the pause is not dropped).
    // Monotonic clock: a wall clock set back would stretch the pause.
    const sinceRepair = performance.now() - lastRepairAt;
    if (lastRepairAt > 0 && sinceRepair < REPAIR_PAUSE_MS) {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => { debounceTimer = null; check(); }, REPAIR_PAUSE_MS - sinceRepair);
      return;
    }
    const outcome = repairClaudeJsonOnce(path, repairOpts);
    if (outcome === 'repaired') lastRepairAt = performance.now();
    if (outcome === 'busy') {
      if (attempt < BUSY_RETRIES) {
        retryTimer = setTimeout(() => { retryTimer = null; check(attempt + 1); }, BUSY_RETRY_MS);
      } else {
        log('repair skipped: the file stayed in use by another program');
      }
    }
  }

  function onChange(): void {
    if (debounceTimer) clearTimeout(debounceTimer);
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    debounceTimer = setTimeout(() => { debounceTimer = null; check(); }, DEBOUNCE_MS);
  }

  function tryStartWatch(): void {
    if (stopped) return;
    if (!existsSync(path)) {
      // File hasn't been created yet (user hasn't run claude). Try again later.
      setTimeout(tryStartWatch, 5000).unref?.();
      return;
    }
    try {
      watcher = watch(path, { persistent: false }, onChange);
      log(`watching ${path}`);
      // Run an initial check in case the file is already corrupt at startup.
      onChange();
    } catch (err) {
      log(`failed to start watch: ${(err as Error).message} — retrying in 10s`);
      setTimeout(tryStartWatch, 10000).unref?.();
    }
  }

  tryStartWatch();

  return {
    stop(): void {
      stopped = true;
      if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (watcher) { try { watcher.close(); } catch { /* ignore */ } watcher = null; }
    },
  };
}
