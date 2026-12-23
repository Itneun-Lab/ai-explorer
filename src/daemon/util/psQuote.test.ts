import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { psLiteral } from './psQuote.js';
import { windowsPowerShell } from './systemRoot.js';

describe('psLiteral', () => {
  it('doubles every quote character PowerShell ends a string at', () => {
    expect(psLiteral('plain')).toBe("'plain'");
    expect(psLiteral("it's")).toBe("'it''s'");
    expect(psLiteral('Kim\u2019s')).toBe("'Kim\u2019\u2019s'");
    expect(psLiteral('\u2018a\u201Ab\u201B')).toBe("'\u2018\u2018a\u201A\u201Ab\u201B\u201B'");
  });

  it.runIf(process.platform === 'win32')('round-trips through real Windows PowerShell as plain text', () => {
    const tricky = [
      String.raw`D:\Kim’s ‘data’ ‚x‛ 'y'`,
      '한글 폴더 & | ; $env:PATH $(Get-Date) `n',
      'C:\\a"b\\',
    ];
    for (const text of tricky) {
      // The value travels inside the script text; stdout must give it back.
      const script = `[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Write(${psLiteral(text)})`;
      const r = spawnSync(windowsPowerShell(), [
        '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
      ], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe(text);
    }
  }, 60_000);
});
