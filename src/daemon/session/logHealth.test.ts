import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LogHealth } from './logHealth.js';
import { DataPathMonitor } from '../lifecycle/DataPathMonitor.js';

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });
const full = Object.assign(new Error('no space'), { code: 'ENOSPC' });

describe('LogHealth', () => {
  it('says once that a log fails and once that all save again', () => {
    const got: (string | null)[] = [];
    const h = new LogHealth((r) => got.push(r));
    h.result('a', null);
    h.result('a', full); h.result('a', full); h.result('b', full);
    expect(got).toEqual(['ENOSPC']);
    h.result('c', null); // a tab that never failed says nothing about the others
    expect(got).toEqual(['ENOSPC']);
    h.forget('a');
    expect(got).toEqual(['ENOSPC']);
    h.forget('b');
    expect(got).toEqual(['ENOSPC', null]);
    expect(console.error).toHaveBeenCalledTimes(2);
  });

  it('one recovered tab clears the quiet ones too; one that still fails comes back', () => {
    const got: (string | null)[] = [];
    const h = new LogHealth((r) => got.push(r));
    h.result('a', full); h.result('quiet', full);
    h.result('a', null);
    expect(got).toEqual(['ENOSPC', null]);
    h.result('quiet', full);
    expect(got).toEqual(['ENOSPC', null, 'ENOSPC']);
  });

  it('reaches the storage status next to the folder state', () => {
    const m = new DataPathMonitor({ path: 'D:\\x' });
    const got: unknown[] = [];
    m.onChange((s) => got.push(s));
    m.setLogError('ENOSPC');
    expect(m.status()).toEqual({ ok: true, path: 'D:\\x', logError: 'ENOSPC' });
    m.setLogError(null);
    expect(got).toEqual([{ ok: true, path: 'D:\\x', logError: 'ENOSPC' }, { ok: true, path: 'D:\\x' }]);
  });
});
