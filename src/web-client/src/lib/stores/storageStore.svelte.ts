import { HttpError } from '../api/httpClient';

/**
 * Data-folder reachability, pushed by the daemon (`{ t: 'storage' }` on
 * connect and on every change). Drives MainScreen's warning banner.
 */
class StorageStore {
  ok = $state(true);
  path = $state('');
  reason = $state<string | undefined>(undefined);
  /** Why a tab's log cannot be written now, though the folder is there. */
  logError = $state<string | undefined>(undefined);

  set(s: { ok: boolean; path: string; reason?: string; logError?: string }): void {
    this.ok = s.ok;
    this.path = s.path;
    this.reason = s.reason;
    this.logError = s.logError;
  }
}

export const storageStore = new StorageStore();

/** The daemon refused a new/restored tab because the data folder is gone. */
export class DataUnreachableError extends Error {
  constructor() {
    super('데이터 폴더에 접근할 수 없습니다');
    this.name = 'DataUnreachableError';
  }
}

/** Lifts the daemon's 503 'data-unreachable' into a readable error. */
export function liftDataUnreachable(err: unknown): unknown {
  return err instanceof HttpError && err.status === 503 && err.message === 'data-unreachable'
    ? new DataUnreachableError()
    : err;
}
