import { describe, expect, it } from 'vitest';
import { hasQuitFlag } from './singleInstance';

describe('hasQuitFlag', () => {
  it("sees the installer's --quit, also with stray quotes or spaces around it", () => {
    expect(hasQuitFlag(['C:\\AI Explorer\\AI Explorer.exe', '--quit'])).toBe(true);
    expect(hasQuitFlag(['app.exe', '"--quit"'])).toBe(true);
    expect(hasQuitFlag(['app.exe', ' --quit '])).toBe(true);
    expect(hasQuitFlag(['--quit'])).toBe(true);
  });

  it('is false for an ordinary launch', () => {
    expect(hasQuitFlag(['app.exe'])).toBe(false);
    expect(hasQuitFlag(['app.exe', '--cwd', 'D:\\work', '--tool', 'claude'])).toBe(false);
    expect(hasQuitFlag(['app.exe', '--quitter'])).toBe(false);
    expect(hasQuitFlag(undefined as unknown as string[])).toBe(false);
  });

  it('never reads a folder or tool value as the flag', () => {
    expect(hasQuitFlag(['app.exe', '--cwd', 'D:\\proj --quit', '--tool', 'claude'])).toBe(false);
    expect(hasQuitFlag(['app.exe', '--cwd', '--quit'])).toBe(false);
    expect(hasQuitFlag(['app.exe', '--tool', '--quit'])).toBe(false);
    // Explorer's %V for a drive root ends in a backslash, which glues the
    // rest of the line into the folder token.
    expect(hasQuitFlag(['app.exe', '--cwd', 'D:" --quit --tool claude'])).toBe(false);
    expect(hasQuitFlag(['app.exe', '--cwd D:\\x --quit'])).toBe(false);
    // A folder given alone (positional).
    expect(hasQuitFlag(['app.exe', 'D:\\a --quit'])).toBe(false);
  });

  it('still sees --quit after a folder value', () => {
    expect(hasQuitFlag(['app.exe', '--cwd', 'D:\\work', '--quit'])).toBe(true);
  });
});
