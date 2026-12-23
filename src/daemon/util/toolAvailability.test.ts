import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  detect,
  invalidate,
  leaveOutAvailability,
  probeExists,
  _resetForTests,
  CACHE_TTL_MS,
  SUPPORTED_AVAILABILITY_TOOLS,
  type ToolAvailabilityDeps,
} from './toolAvailability.js';

beforeEach(() => { _resetForTests(); });

function makeDeps(overrides: Partial<ToolAvailabilityDeps> = {}): ToolAvailabilityDeps {
  return {
    exists: vi.fn().mockResolvedValue(true),
    now: () => 1000,
    ...overrides,
  };
}

describe('toolAvailability.detect', () => {
  it('probes all four supported tools in parallel and returns a complete record', async () => {
    const exists = vi.fn().mockResolvedValue(true);
    const result = await detect(makeDeps({ exists }));
    expect(result).toEqual({ claude: true, codex: true, agy: true, opencode: true });
    expect(exists).toHaveBeenCalledTimes(4);
    for (const t of SUPPORTED_AVAILABILITY_TOOLS) expect(exists).toHaveBeenCalledWith(t);
  });

  it('an AI-only install reads OpenCode as not installed without looking it up', async () => {
    leaveOutAvailability(['shell', 'cursor', 'opencode']);
    const exists = vi.fn().mockResolvedValue(true);
    const result = await detect(makeDeps({ exists }));
    expect(result).toEqual({ claude: true, codex: true, agy: true, opencode: false });
    expect(exists).not.toHaveBeenCalledWith('opencode');
  });

  it('returns true/false per tool based on the exists callback', async () => {
    const exists = vi.fn().mockImplementation(async (name: string) => name === 'claude' || name === 'agy');
    const result = await detect(makeDeps({ exists }));
    expect(result).toEqual({ claude: true, codex: false, agy: true, opencode: false });
  });

  it('treats an exists() throw as "not installed" rather than failing the whole detect', async () => {
    const exists = vi.fn().mockImplementation(async (name: string) => {
      if (name === 'codex') throw new Error('spawn ENOENT');
      return true;
    });
    const result = await detect(makeDeps({ exists }));
    expect(result.codex).toBe(false);
    expect(result.claude).toBe(true);
  });

  it('caches the result for CACHE_TTL_MS — second call within TTL does not re-probe', async () => {
    const exists = vi.fn().mockResolvedValue(true);
    const now = vi.fn().mockReturnValue(1000);
    const deps = makeDeps({ exists, now });
    await detect(deps);
    now.mockReturnValue(1000 + CACHE_TTL_MS - 1);
    await detect(deps);
    expect(exists).toHaveBeenCalledTimes(4); // 4 tools, single probe round
  });

  it('re-probes after the cache TTL expires', async () => {
    const exists = vi.fn().mockResolvedValue(true);
    const now = vi.fn().mockReturnValue(1000);
    const deps = makeDeps({ exists, now });
    await detect(deps);
    now.mockReturnValue(1000 + CACHE_TTL_MS + 1);
    await detect(deps);
    expect(exists).toHaveBeenCalledTimes(8); // two probe rounds × 4 tools
  });

  it('invalidate() forces the next detect() to re-probe', async () => {
    const exists = vi.fn().mockResolvedValue(true);
    const deps = makeDeps({ exists });
    await detect(deps);
    invalidate();
    await detect(deps);
    expect(exists).toHaveBeenCalledTimes(8);
  });
});

describe('probeExists (where.exe can hang on a dead network path in PATH)', () => {
  it('answers from the exit code', async () => {
    expect(await probeExists(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })).toBe(true);
    expect(await probeExists(process.execPath, ['-e', 'process.exit(1)'], { stdio: 'ignore' })).toBe(false);
  });

  it('gives up after the timeout, ends the probe and does not block the tab', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const t0 = Date.now();
    try {
      const r = await probeExists(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }, 300);
      expect(r).toBe(true);
      expect(Date.now() - t0).toBeLessThan(5000);
    } finally {
      errSpy.mockRestore();
    }
  });
});
