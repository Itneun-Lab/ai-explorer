import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { installerNameOf, parseVersion } from './release';

/** A downloaded, checked installer waiting to be run. */
export interface PendingUpdate {
  version: string;
  sha256: string;
  pageUrl: string;
}

export interface UpdateState {
  /** Last time GitHub answered (ms). */
  lastCheckAt?: number;
  pending?: PendingUpdate;
  /** A version whose install was started. Written before the install, so
   *  whatever goes wrong, the next start doesn't run the same one again. */
  attempted?: string;
  /** The user pressed 지금 업데이트 for this version. */
  requested?: string;
}

/** What install-update.ps1 leaves behind. */
export interface InstallResult {
  version: string;
  ok: boolean;
  /** Where it stopped: `wait`, `hash`, `setup`, `verify`, `done`. */
  stage: string;
  exitCode: number | null;
  /** The previous version was put back (or nothing had been changed). */
  restored: boolean;
}

/** Installers, state and the backup. Local, not roaming: about 500 MB while
 *  installing. */
export function updatesDir(env: Record<string, string | undefined> = process.env): string {
  if (env['AI_EXPLORER_ROOT']) return join(env['AI_EXPLORER_ROOT'], 'updates');
  return join(env['LOCALAPPDATA'] || join(homedir(), 'AppData', 'Local'), 'ai-explorer', 'updates');
}

const HASH = /^[0-9a-f]{64}$/;
const plainVersion = (v: unknown): v is string => {
  const p = typeof v === 'string' ? parseVersion(v) : null;
  return p !== null && !p.pre && p.parts.join('.') === v;
};

function readJson(file: string): Record<string, unknown> | null {
  try {
    const j: unknown = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return j && typeof j === 'object' && !Array.isArray(j) ? j as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export class UpdateStore {
  constructor(readonly dir: string = updatesDir()) {}

  /** The installer's place is made from its version, never read from the
   *  state file. */
  installerPath(version: string): string {
    return join(this.dir, basename(installerNameOf(version)));
  }

  read(): UpdateState {
    const j = readJson(join(this.dir, 'state.json'));
    if (!j) return {};
    const out: UpdateState = {};
    if (typeof j['lastCheckAt'] === 'number') out.lastCheckAt = j['lastCheckAt'];
    if (plainVersion(j['attempted'])) out.attempted = j['attempted'];
    if (plainVersion(j['requested'])) out.requested = j['requested'];
    const p = j['pending'] as Partial<PendingUpdate> | undefined;
    if (p && plainVersion(p.version) && typeof p.sha256 === 'string' && HASH.test(p.sha256)) {
      out.pending = { version: p.version, sha256: p.sha256, pageUrl: typeof p.pageUrl === 'string' ? p.pageUrl : '' };
    }
    return out;
  }

  /** Throws when it can't be saved: an install must not start unrecorded. */
  write(state: UpdateState): void {
    mkdirSync(this.dir, { recursive: true });
    const file = join(this.dir, 'state.json');
    writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2), 'utf8');
    renameSync(`${file}.tmp`, file);
  }

  patch(p: { [K in keyof UpdateState]?: UpdateState[K] | undefined }): UpdateState {
    const next = { ...this.read(), ...p } as Record<string, unknown>;
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    this.write(next as UpdateState);
    return next as UpdateState;
  }

  readResult(): InstallResult | null {
    const j = readJson(join(this.dir, 'result.json'));
    if (!j || !plainVersion(j['version'])) return null;
    return {
      version: j['version'],
      ok: j['ok'] === true,
      stage: typeof j['stage'] === 'string' ? j['stage'] : '',
      exitCode: typeof j['exitCode'] === 'number' ? j['exitCode'] : null,
      restored: j['restored'] === true,
    };
  }

  clearResult(): void {
    try { unlinkSync(join(this.dir, 'result.json')); } catch { /* none */ }
  }
}
