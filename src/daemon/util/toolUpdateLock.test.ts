import { afterEach, describe, expect, it } from 'vitest';
import { beginToolUpdate, endToolUpdate, updateBlocking } from './toolUpdateLock.js';

afterEach(() => { endToolUpdate('codex'); });

describe('updateBlocking', () => {
  it('nothing is blocked while no update runs', () => {
    expect(updateBlocking('codex', 'codex')).toBeNull();
  });

  it('blocks by tool, or by the program the command runs (name, path, with arguments)', () => {
    expect(beginToolUpdate('codex')).toBe(true);
    const blocked: [string, string | null][] = [
      ['codex', null],
      ['shell', 'codex'],
      ['shell', 'CODEX.cmd'],
      ['shell', 'codex --no-alt-screen'],
      ['shell', 'C:\\npm\\codex.cmd --x'],
      ['shell', '"C:\\npm dir\\codex.cmd" --x "a b"'],
      ['shell', '"C:\\npm dir\\codex.exe"'],
    ];
    for (const [tool, command] of blocked) expect(updateBlocking(tool, command), `${tool} ${command}`).toBe('codex');
    const free: [string, string | null][] = [
      ['claude', null],
      ['shell', null],
      ['shell', 'claude --x codex'],
      ['shell', '"C:\\codex dir\\claude.cmd"'],
      ['shell', 'codexx'],
    ];
    for (const [tool, command] of free) expect(updateBlocking(tool, command), `${tool} ${command}`).toBeNull();
  });
});
