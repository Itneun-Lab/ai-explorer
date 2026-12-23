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
});
