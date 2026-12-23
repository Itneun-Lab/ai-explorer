import { describe, expect, it } from 'vitest';
import { getWindowsBuildNumber } from './windowsBuild.js';

describe('getWindowsBuildNumber', () => {
  it('returns null on non-Windows platforms', () => {
    const build = getWindowsBuildNumber({ platform: () => 'linux', release: () => '6.8.0' });
    expect(build).toBeNull();
  });

  it('parses the build number from a typical Windows release string', () => {
    const build = getWindowsBuildNumber({ platform: () => 'win32', release: () => '10.0.26200' });
    expect(build).toBe(26200);
  });

  it('parses a newer Windows 11 build number', () => {
    const build = getWindowsBuildNumber({ platform: () => 'win32', release: () => '10.0.22631' });
    expect(build).toBe(22631);
  });

  it('returns null when the release string has no third segment', () => {
    const build = getWindowsBuildNumber({ platform: () => 'win32', release: () => '10.0' });
    expect(build).toBeNull();
  });

  it('returns null when the release string is unparseable', () => {
    const build = getWindowsBuildNumber({ platform: () => 'win32', release: () => 'garbage' });
    expect(build).toBeNull();
  });
});
