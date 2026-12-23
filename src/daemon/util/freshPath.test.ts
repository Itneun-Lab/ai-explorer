import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  refreshPath, withFreshPath, pathKeyIn, powershellOutput, _resetForTests, type FreshPathDeps,
} from './freshPath.js';

beforeEach(() => { _resetForTests(); });

function makeDeps(overrides: Partial<FreshPathDeps> = {}): FreshPathDeps {
  return {
    platform: () => 'win32',
    queryPath: vi.fn().mockResolvedValue('C:\\fresh\\path'),
    ...overrides,
  };
}

describe('pathKeyIn', () => {
  it('finds the PATH key regardless of casing', () => {
    expect(pathKeyIn({ Path: 'x' })).toBe('Path');
    expect(pathKeyIn({ PATH: 'x' })).toBe('PATH');
    expect(pathKeyIn({ path: 'x' })).toBe('path');
  });

  it('defaults to PATH when no path-like key exists', () => {
    expect(pathKeyIn({ FOO: 'bar' })).toBe('PATH');
  });
});

describe('refreshPath + withFreshPath', () => {
  it('no-ops on non-Windows — queryPath is never called', async () => {
    const queryPath = vi.fn();
    await refreshPath(makeDeps({ platform: () => 'linux', queryPath }));
    expect(queryPath).not.toHaveBeenCalled();
  });

  it('before any refresh, withFreshPath falls back to the base env PATH unchanged', () => {
    const env = withFreshPath({ Path: 'C:\\old\\path', OTHER: 'kept' });
    expect(env.Path).toBe('C:\\old\\path');
    expect(env.OTHER).toBe('kept');
  });

  it('after refreshPath resolves, withFreshPath rewrites the SAME key (preserving casing): registry first, then process-only entries', async () => {
    await refreshPath(makeDeps());
    const env = withFreshPath({ Path: 'C:\\old\\path', OTHER: 'kept' });
    expect(env.Path).toBe('C:\\fresh\\path;C:\\old\\path');
    expect(env.PATH).toBeUndefined(); // no duplicate differently-cased key
    expect(env.OTHER).toBe('kept');
  });

  it('merge dedups case-insensitively and ignores trailing slashes and empty entries', async () => {
    await refreshPath(makeDeps({ queryPath: vi.fn().mockResolvedValue('C:\\A;C:\\B') }));
    const env = withFreshPath({ Path: 'c:\\b\\;;C:\\C' });
    expect(env.Path).toBe('C:\\A;C:\\B;C:\\C');
  });

  it('a failed queryPath (null) leaves a previously-cached value intact', async () => {
    await refreshPath(makeDeps({ queryPath: vi.fn().mockResolvedValue('C:\\good\\path') }));
    await refreshPath(makeDeps({ queryPath: vi.fn().mockResolvedValue(null) }));
    const env = withFreshPath({ Path: 'C:\\old\\path' });
    expect(env.Path).toBe('C:\\good\\path;C:\\old\\path');
  });

  it('withFreshPath copies every other env var untouched', () => {
    const env = withFreshPath({ Path: 'C:\\x', A: '1', B: '2' });
    expect(env).toMatchObject({ A: '1', B: '2' });
  });
});

describe.runIf(process.platform === 'win32')('the registry PATH query (real PowerShell)', () => {
  // PowerShell prints to a pipe in the console code page (cp949 on Korean
  // Windows); read as UTF-8, a folder under a Korean user name came back
  // garbled and named nothing.
  it('reads a folder name with Korean in it intact', async () => {
    const folder = 'C:\\Users\\사용자\\AppData\\Roaming\\npm';
    expect(await powershellOutput(`'${folder}'`)).toBe(folder);
  }, 20_000);

  it('a failed query is no answer, whatever it printed (the cached PATH is kept)', async () => {
    expect(await powershellOutput(`'C:\\half'; exit 3`)).toBeNull();
  }, 20_000);

  it('keeps Korean intact across the pipe\u2019s chunks (a long PATH)', async () => {
    // 300 KB: several 64 KB pipe reads. 65536 is no multiple of 3, so some
    // 3-byte character always falls across a break between two of them.
    expect(await powershellOutput(`'가' * 100000`)).toBe('가'.repeat(100000));
  }, 20_000);
});
