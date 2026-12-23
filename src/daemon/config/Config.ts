import { randomBytes } from 'node:crypto';
import {
  closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync,
  writeFileSync, writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  FOUR_PANE_IDS, SETTINGS, SETTING_KEYS, SUPPORTED_TOOLS, type PaneAssignments, type Tool, type UserSettings,
} from '../../shared/settings.js';

export { SUPPORTED_TOOLS };

/** config.json: the user's settings (shared/settings.ts) and what the app
 *  itself keeps there. Keys it doesn't know — left by other versions, such as
 *  the usage* ones from before v3.5.45 — stay in the file untouched. */
export interface ConfigData extends Partial<Omit<UserSettings, 'dataPath'>>, Pick<UserSettings, 'dataPath'> {
  /** Legacy bearer token from the HTTP/LAN days (base64url, 32 bytes). Read
   *  by nothing any more; still written so old and new config files match. */
  token: string;
  /** Legacy listener address and port. Read by nothing any more (the app has
   *  no listener); still written so old and new config files match. */
  bind: string;
  port: number;
  /** 원격 웹(별도 서버). 없으면 꺼짐·58490. 전역 설정 API에는 넣지 않는다(설정 화면 "원격 웹"이 /api/remote로 저장). */
  remoteWeb?: { enabled: boolean; port: number };
  /** Epoch ms of the last startup auto-update check (a record only). */
  lastCliAutoUpdateAt?: number;
  /** Per CLI: the version whose startup install last failed (or was blocked
   *  by a copy running outside the app) and when. That same version is not
   *  retried for a day, so a broken install doesn't hold up every launch. */
  cliUpdateHeld?: Record<string, { version: string; at: number }>;
  /** An install made after the app became AI-only (2026-12): the tools in
   *  RETIRED_TOOLS (cmd/PowerShell tab, Cursor, OpenCode) are not offered and
   *  can't be opened. Written only by whoever creates a new config — the
   *  installer (post-install.ps1) or bootstrap — and only when this folder
   *  has no session.db either (newInstall). Never added to a config that
   *  exists: absent is an install from before, whose tools all stay as they
   *  were, and nothing is written to it. Not settable through PUT /api/settings. */
  aiOnly?: boolean;
}

/** A config being created now belongs to a new install, unless the app was
 *  used here before: a session.db beside it (its config.json was deleted or
 *  lost) is someone's existing tabs, so they keep every tool. The installer
 *  (post-install.ps1) decides the same way. */
export function isNewInstall(configPath: string): boolean {
  return !existsSync(join(dirname(configPath), 'session.db'));
}

/** Tools a new install no longer has (see ConfigData.aiOnly). */
export const RETIRED_TOOLS: readonly Tool[] = ['shell', 'cursor', 'opencode'];

/** The tools this install can't offer or open: RETIRED_TOOLS for an AI-only
 *  install, none for an existing one. Tabs and restores of rows already in
 *  the database never ask this — only a new tab does. */
export function retiredTools(config: Pick<ConfigData, 'aiOnly'>): readonly Tool[] {
  return config.aiOnly === true ? RETIRED_TOOLS : [];
}

const DEFAULT_PORT = 58479;
const DEFAULT_BIND = '127.0.0.1';

/** This start found config.json unreadable and restored config.json.bak —
 *  the save before the last one, so the latest change (even the data
 *  folder) may be undone. Shown to the user (GET /api/settings). */
export interface ConfigRestore {
  /** Where the unreadable file was kept, or null if it couldn't be copied. */
  keptAs: string | null;
}
let restoredAtStart: ConfigRestore | null = null;

/** Whether this start restored config.json from its backup. */
export function configRestoredAtStart(): ConfigRestore | null {
  return restoredAtStart;
}


export const Config = {
  bootstrap(path: string): ConfigData {
    restoredAtStart = null;
    if (existsSync(path)) {
      let data: ConfigData;
      try {
        data = this.load(path);
      } catch (err) {
        // A file cut short (power loss, crash) or broken by a hand edit would
        // stop every start. Fall back to the copy kept by the last save. A
        // file that only can't be read (still locked after the retries) is
        // not broken: replacing it with an older copy would lose settings.
        if (!(err instanceof ConfigParseError)) throw err;
        const recovered = recoverFromBackup(path, err);
        if (!recovered) throw err;
        data = recovered;
      }
      let dirty = false;
      // Config predating onboardingDone. Decided BEFORE the dataPathConfirmed
      // migration below: an explicit dataPathConfirmed:false is a fresh
      // install still in its first run (the installer writes the config
      // before the app's first launch) → it gets the guide. Anything else
      // is an existing user → the guide must never appear for them.
      if (data.onboardingDone === undefined) {
        data = { ...data, onboardingDone: data.dataPathConfirmed === false ? false : true };
        dirty = true;
      }
      // aiOnly is never added here: a config without it is an install from
      // before (even one whose setup guide isn't finished), and stays so.
      // Existing install (config predates dataPathConfirmed): the user was
      // already running with a data folder, so mark it confirmed and persist
      // — the first-run picker must not appear on an upgrade.
      if (data.dataPathConfirmed === undefined) {
        data = { ...data, dataPathConfirmed: true };
        dirty = true;
      }
      // Nothing here listens any more, but an older version opened for
      // rollback would: never leave it a legacy 0.0.0.0.
      if (data.bind !== DEFAULT_BIND) {
        data = { ...data, bind: DEFAULT_BIND };
        dirty = true;
      }
      if (dirty) writeConfig(path, data);
      return data;
    }
    const token = randomBytes(32).toString('base64url');
    const dataPath = join(dirname(path), 'data');
    // Fresh install: dataPathConfirmed and onboardingDone explicitly false so
    // first-run shows the setup guide — also after quitting it halfway (a
    // missing flag would read as "config predates the flag" on next start).
    const data: ConfigData = {
      token,
      bind: DEFAULT_BIND,
      port: DEFAULT_PORT,
      dataPath,
      dataPathConfirmed: false,
      onboardingDone: false,
      ...(isNewInstall(path) ? { aiOnly: true } : {}),
    };
    mkdirSync(dirname(path), { recursive: true });
    writeConfig(path, data);
    return data;
  },

  load(path: string): ConfigData {
    let raw: string;
    try {
      raw = readConfigText(path);
    } catch (err) {
      throw new Error(`config file not found at ${path}: ${(err as Error).message}`);
    }
    let parsed: unknown;
    try {
      // Strip a leading UTF-8 BOM. Windows PowerShell 5.1's
      // `Set-Content -Encoding UTF8` (used by the installer's post-install
      // script) prepends EF BB BF, and Node's readFileSync('utf8') keeps it;
      // JSON.parse then throws on the leading ﻿. Notepad also adds a BOM.
      parsed = JSON.parse(raw.replace(/^﻿/, ''));
    } catch (err) {
      throw new ConfigParseError(`failed to parse config at ${path}: ${(err as Error).message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ConfigParseError(`failed to parse config at ${path}: not a settings object`);
    }
    return sanitize(parsed as ConfigData);
  },

  update(
    path: string,
    patch: Partial<Omit<ConfigData, 'aiOnly'>>,
    io: WriteOptions = {},
  ): ConfigData {
    const cur = this.load(path);
    const next: ConfigData = sanitize({ ...cur, ...patch });
    writeConfig(path, next, io);
    return next;
  },
};

/** config.json is there but is not a config: cut short, broken by a hand
 *  edit, or valid JSON that isn't an object. Only this is restored from
 *  config.json.bak at start. */
export class ConfigParseError extends Error {}

interface WriteOptions {
  /** Tests: where the temp file goes. */
  tempName?: (path: string) => string;
  /** Tests: stand-in for the rename that swaps the new file in. */
  rename?: (from: string, to: string) => void;
  /** false when restoring from .bak, so the broken file never replaces it. */
  keepBackup?: boolean;
}

const isBusy = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
};
const pause = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** Read config.json, retried briefly while another program (antivirus, a
 *  backup tool, an editor saving) holds it. */
export function readConfigText(path: string, read: (p: string) => string = (p) => readFileSync(p, 'utf8')): string {
  for (let attempt = 0; ; attempt++) {
    try {
      return read(path);
    } catch (err) {
      if (attempt >= 4 || !isBusy(err)) throw err;
      pause(50);
    }
  }
}

/**
 * Save config.json without ever leaving it half-written: the new text goes to
 * a temp file beside it and is flushed, the current file is kept as
 * config.json.bak, then the temp file replaces it in one rename. A save that
 * fails (full disk) leaves the current file as it was.
 */
function writeConfig(path: string, data: ConfigData, io: WriteOptions = {}): void {
  const text = JSON.stringify(data, null, 2);
  const tmp = io.tempName?.(path) ?? `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, text, null, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* it is the failure being reported */ }
    throw err;
  }
  const existed = existsSync(path);
  let backedUp = false;
  if (io.keepBackup !== false && existed) {
    try { copyFileSync(path, `${path}.bak`); backedUp = true; } catch { /* decided below */ }
  }
  try {
    (io.rename ?? renameWithRetry)(tmp, path);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* a stray temp file is harmless */ }
    // Something holds config.json without letting it be replaced (antivirus,
    // an editor). Writing in place can leave it half-written, so only when a
    // whole copy is there to restore it from at the next start: the .bak just
    // made, or (restoring) the .bak this data came from. Otherwise the save
    // fails and the current file stays as it was.
    if (existed && !backedUp && io.keepBackup !== false) throw err;
    writeFileSync(path, text, { encoding: 'utf8' });
  }
}

function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      if (attempt >= 4 || !isBusy(err)) throw err;
      pause(50);
    }
  }
}

/** Start-up only: config.json cannot be read, so use the copy the last save
 *  kept. The unreadable file is kept beside it for the user to look at. */
function recoverFromBackup(path: string, cause: ConfigParseError): ConfigData | null {
  const bak = `${path}.bak`;
  if (!existsSync(bak)) return null;
  let data: ConfigData;
  try { data = Config.load(bak); } catch { return null; }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const kept = `${path}.corrupt-${stamp}`;
  let keptAs: string | null = kept;
  try { copyFileSync(path, kept); } catch { keptAs = null; /* restoring still beats not starting */ }
  writeConfig(path, data, { keepBackup: false });
  restoredAtStart = { keptAs };
  console.error(`[ai-explorer] config.json could not be read (${cause.message}); restored the copy from the last save. The unreadable file is kept as ${kept}`);
  return data;
}

/**
 * Strip tool slugs no longer in SUPPORTED_TOOLS from paneAssignments.
 * Older configs may carry `gemini` (or other removed
 * tools) from previous releases — the PUT /api/settings schema rejects
 * those entries with `must be equal to one of the allowed values`, which
 * means a user with a stale config can't save ANY setting until the bad
 * keys are scrubbed. Sanitize on load + on every update so the file
 * self-heals the first time it's touched.
 */
function sanitize(data: ConfigData): ConfigData {
  // An AI-only install drops its retired tools the same way (a hand edit, or
  // a pane set under an older version): PUT refuses them, and Settings sends
  // every pane on each save, so one left in would block all of 설정.
  const retired = retiredTools(data);
  const tools = new Set<string>(SUPPORTED_TOOLS.filter((t) => !retired.includes(t)));
  const result: ConfigData = { ...data };
  // A hand edit that put something other than text in a text setting reads
  // as not set: the screen trips on it (a numeric font left every terminal at
  // "불러오는 중…", a numeric extra-args line breaks 설정 and new tabs).
  // Absent is safe for all of them. Other kinds are left as they were:
  // "365" for 기록 보관 일수 works today, and dropping it would bring the
  // 30-day default and remove logs the user meant to keep. dataPath is left
  // alone too: dropping it would quietly move the data folder.
  // A number written as text ("365") becomes that number: 설정 checks for a
  // number and sent the default back on the next 적용, so the 30-day default
  // would replace the 365 shown on screen and remove those logs.
  const loose = result as unknown as Record<string, unknown>;
  for (const k of SETTING_KEYS) {
    const type = SETTINGS[k].schema.type;
    const v = loose[k];
    if (type === 'number' || type === 'integer') {
      if (typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(v)) {
        const n = Number(v);
        if (Number.isFinite(n) && (type === 'number' || Number.isInteger(n))) loose[k] = n;
      }
      continue;
    }
    if (k === 'dataPath' || type !== 'string') continue;
    if (v !== undefined && v !== null && typeof v !== 'string') delete loose[k];
  }
  const opts = loose['cliOptions'];
  if (opts && typeof opts === 'object' && !Array.isArray(opts)) {
    const clean: Record<string, unknown> = {};
    for (const [tool, o] of Object.entries(opts as Record<string, unknown>)) {
      if (o && typeof o === 'object' && !Array.isArray(o) && 'extraArgs' in o && typeof (o as { extraArgs: unknown }).extraArgs !== 'string') {
        const { extraArgs: _drop, ...rest } = o as Record<string, unknown>;
        clean[tool] = rest;
      } else {
        clean[tool] = o;
      }
    }
    loose['cliOptions'] = clean;
  }
  if (data.paneAssignments) {
    const clean: PaneAssignments = {};
    for (const id of FOUR_PANE_IDS) {
      const v = data.paneAssignments[id];
      if (typeof v === 'string' && tools.has(v)) clean[id] = v as Tool;
    }
    result.paneAssignments = clean;
  }
  return result;
}
