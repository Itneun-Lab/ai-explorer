import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const iss = readFileSync(fileURLToPath(new URL('../../installer/setup.iss', import.meta.url)), 'utf8');

describe('installer/setup.iss', () => {
  it('keeps the AppId every existing install was made with', () => {
    expect(/^AppId=(.+)$/m.exec(iss)?.[1]?.trim()).toBe('{{8A1E4F60-5C9A-4F0E-9E0A-3F6B1A2D9B71}}');
  });

  it('looks up the uninstall key Inno really writes for that AppId', () => {
    // Inno unescapes "{{" to "{" and leaves "}}" alone.
    const appId = /^AppId=(.+)$/m.exec(iss)![1]!.trim().replace('{{', '{');
    const key = /^\s*UninstallKey = '(.+)';/m.exec(iss)?.[1];
    expect(key).toBe(`Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${appId}_is1`);
  });

  it('does not pass RedirectionGuard on to the app it launches', () => {
    // On by default since Inno 6.7; it breaks junctions in every tab.
    expect(/^RedirectionGuard=(.+)$/m.exec(iss)?.[1]?.trim()).toBe('no');
  });

  it('puts the app folder on the user PATH through SetUserPath only, and never as a plain string', () => {
    // {olddata};{app} added the folder again on every update, and a plain
    // string stops %USERPROFILE%\… entries from working.
    expect(iss).not.toMatch(/^Root: .*Subkey: "Environment"/m);
    expect(iss).not.toMatch(/RegWriteStringValue\(HKEY_CURRENT_USER, 'Environment'/);
    expect(iss.match(/RegWriteExpandStringValue\(HKEY_CURRENT_USER, 'Environment', 'Path'/g)).toHaveLength(1);
    expect(iss).toMatch(/CurStep = ssInstall then SetUserPath\(True\)/);
    expect(iss).toMatch(/CurUninstallStep = usUninstall then SetUserPath\(False\)/);
  });

  it('only cleans up leftovers inside the app folder, never what the app still uses', () => {
    const names = [...iss.matchAll(/^Type: (?:files|filesandordirs); Name: "(.+)"$/gm)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThan(0);
    const used = [
      'resources\\app.asar',
      'resources\\app.asar.unpacked\\node_modules\\better-sqlite3\\prebuilds\\win32-x64.node',
      'resources\\app.asar.unpacked\\node_modules\\node-pty\\build\\Release\\conpty.node',
      'resources\\app.asar.unpacked\\node_modules\\node-pty\\build\\Release\\conpty\\OpenConsole.exe',
      'resources\\app.asar.unpacked\\node_modules\\node-pty\\prebuilds\\win32-x64\\conpty.node',
      'resources\\app.asar.unpacked\\node_modules\\koffi\\build\\koffi\\win32_x64\\koffi.node',
    ].map((p) => `{app}\\${p}`);
    for (const name of names) {
      expect(name.startsWith('{app}\\')).toBe(true);
      const pattern = new RegExp(`^${name.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^\\\\]*')}(\\\\|$)`, 'i');
      expect(used.filter((p) => pattern.test(p))).toEqual([]);
    }
  });
});
