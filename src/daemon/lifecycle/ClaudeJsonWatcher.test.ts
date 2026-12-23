import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repairClaudeJsonOnce, startClaudeJsonWatcher } from './ClaudeJsonWatcher.js';

let dir: string;
let file: string;
let backups: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aie-claude-json-'));
  file = join(dir, '.claude.json');
  backups = join(dir, 'backups');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const DAMAGED = '{"numStartups":5,"projects":{}}tartups":4}\n';

describe('repairClaudeJsonOnce', () => {
  it('cuts the trailing fragment, after backing up the damaged file', () => {
    writeFileSync(file, DAMAGED);
    expect(repairClaudeJsonOnce(file, { backupDir: backups, now: () => 42 })).toBe('repaired');
    expect(readFileSync(file, 'utf8')).toBe('{"numStartups":5,"projects":{}}');
    expect(readFileSync(join(backups, 'claude-json-42.corrupt'), 'utf8')).toBe(DAMAGED);
    expect(readdirSync(dir).filter((n) => n.includes('aie-repair-tmp'))).toEqual([]);
  });

  it('leaves a valid file and other damage alone', () => {
    writeFileSync(file, '{"a":1}');
    expect(repairClaudeJsonOnce(file, { backupDir: backups })).toBe('valid');
    writeFileSync(file, '{"a":');
    expect(repairClaudeJsonOnce(file, { backupDir: backups })).toBe('unrepairable');
    expect(readFileSync(file, 'utf8')).toBe('{"a":');
    expect(existsSync(backups)).toBe(false);
  });

  it('does not repair when the damaged file cannot be backed up', () => {
    writeFileSync(file, DAMAGED);
    writeFileSync(backups, 'a file where the backup folder should be');
    expect(repairClaudeJsonOnce(file, { backupDir: backups })).toBe('no-backup');
    expect(readFileSync(file, 'utf8')).toBe(DAMAGED);
  });

  it('does not overwrite a file a claude rewrote while it was being looked at', () => {
    writeFileSync(file, '{"numStartups":6}');
    let reads = 0;
    const read = (p: string): string => (++reads === 1 ? DAMAGED : readFileSync(p, 'utf8'));
    expect(repairClaudeJsonOnce(file, { backupDir: backups, read })).toBe('changed');
    expect(readFileSync(file, 'utf8')).toBe('{"numStartups":6}');
  });

  it('has the replacement written before its last look, and removes it when it backs off', () => {
    writeFileSync(file, '{"numStartups":6}');
    let reads = 0;
    let tmpAtLastLook = false;
    const read = (p: string): string => {
      if (++reads === 1) return DAMAGED;
      tmpAtLastLook = existsSync(`${file}.aie-repair-tmp`);
      return readFileSync(p, 'utf8');
    };
    expect(repairClaudeJsonOnce(file, { backupDir: backups, read })).toBe('changed');
    expect(tmpAtLastLook).toBe(true);
    expect(readdirSync(dir).filter((n) => n.includes('aie-repair-tmp'))).toEqual([]);
  });

  it('backs the same damage up once across retries', () => {
    const backedUp = new Map<string, string>();
    writeFileSync(file, '{"numStartups":6}');
    let reads = 0;
    const changedOnce = (p: string): string => (++reads === 1 ? DAMAGED : readFileSync(p, 'utf8'));
    expect(repairClaudeJsonOnce(file, { backupDir: backups, read: changedOnce, backedUp, now: () => 1 })).toBe('changed');
    writeFileSync(file, DAMAGED);
    expect(repairClaudeJsonOnce(file, { backupDir: backups, backedUp, now: () => 2 })).toBe('repaired');
    expect(readdirSync(backups)).toEqual(['claude-json-1.corrupt']);
  });

  it('backs the same damage up again when the earlier backup is gone', () => {
    const backedUp = new Map<string, string>();
    writeFileSync(file, DAMAGED);
    expect(repairClaudeJsonOnce(file, { backupDir: backups, backedUp, now: () => 1 })).toBe('repaired');
    rmSync(backups, { recursive: true, force: true }); // backups cleaned up meanwhile
    writeFileSync(file, DAMAGED);
    expect(repairClaudeJsonOnce(file, { backupDir: backups, backedUp, now: () => 2 })).toBe('repaired');
    expect(readdirSync(backups)).toEqual(['claude-json-2.corrupt']);
  });

  it('a file held open while it is read is busy (tried again), not a failure', () => {
    writeFileSync(file, DAMAGED);
    const held = (): string => { throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); };
    expect(repairClaudeJsonOnce(file, { backupDir: backups, read: held })).toBe('busy');
    let reads = 0;
    const heldOnSecondLook = (p: string): string => (++reads === 1 ? readFileSync(p, 'utf8') : held());
    expect(repairClaudeJsonOnce(file, { backupDir: backups, read: heldOnSecondLook })).toBe('busy');
    expect(readFileSync(file, 'utf8')).toBe(DAMAGED);
    expect(readdirSync(dir).filter((n) => n.includes('aie-repair-tmp'))).toEqual([]);
    const gone = (): string => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
    expect(repairClaudeJsonOnce(file, { backupDir: backups, read: gone })).toBe('failed');
  });
});

describe('startClaudeJsonWatcher', () => {
  it('repairs damage that comes right after a repair once the pause is over', async () => {
    writeFileSync(file, '{"a":1}');
    const w = startClaudeJsonWatcher({ path: file, backupDir: backups, log: () => {} });
    const until = async (ok: () => boolean, ms: number): Promise<boolean> => {
      const end = Date.now() + ms;
      while (Date.now() < end) { if (ok()) return true; await new Promise((r) => setTimeout(r, 50)); }
      return ok();
    };
    const valid = (): boolean => { try { JSON.parse(readFileSync(file, 'utf8')); return true; } catch { return false; } };
    try {
      await new Promise((r) => setTimeout(r, 400)); // watcher up, first check done
      writeFileSync(file, DAMAGED);
      expect(await until(valid, 3000)).toBe(true);
      writeFileSync(file, '{"numStartups":7}x"}\n');
      expect(await until(valid, 5000)).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe('{"numStartups":7}');
    } finally {
      w.stop();
    }
  }, 60_000);
});
