import { describe, expect, it, vi } from 'vitest';
import { readClipboardFilePaths, realRunPowershell, type ClipboardPathsDeps } from './clipboardPaths.js';

function makeDeps(overrides: Partial<ClipboardPathsDeps> = {}): ClipboardPathsDeps {
  return {
    platform: 'win32',
    runPowershell: vi.fn().mockResolvedValue(''),
    ...overrides,
  };
}

describe('readClipboardFilePaths', () => {
  it('parses one path per line from the FileDropList output', async () => {
    const runPowershell = vi.fn().mockResolvedValue(
      'C:\\Users\\me\\Documents\\a.txt\r\nC:\\Users\\me\\사진\\b 파일.png\r\n',
    );
    const paths = await readClipboardFilePaths(makeDeps({ runPowershell }));
    expect(paths).toEqual([
      'C:\\Users\\me\\Documents\\a.txt',
      'C:\\Users\\me\\사진\\b 파일.png',
    ]);
  });

  it('returns [] when the clipboard has no file drop list (empty output)', async () => {
    const paths = await readClipboardFilePaths(makeDeps());
    expect(paths).toEqual([]);
  });

  it('trims whitespace and drops blank lines', async () => {
    const runPowershell = vi.fn().mockResolvedValue('  C:\\x\\y.txt  \r\n\r\n   \r\n');
    const paths = await readClipboardFilePaths(makeDeps({ runPowershell }));
    expect(paths).toEqual(['C:\\x\\y.txt']);
  });

  it('returns [] on non-Windows platforms without spawning anything', async () => {
    const runPowershell = vi.fn();
    const paths = await readClipboardFilePaths(makeDeps({ platform: 'linux', runPowershell }));
    expect(paths).toEqual([]);
    expect(runPowershell).not.toHaveBeenCalled();
  });

  it('returns [] when powershell fails', async () => {
    const runPowershell = vi.fn().mockRejectedValue(new Error('spawn failed'));
    const paths = await readClipboardFilePaths(makeDeps({ runPowershell }));
    expect(paths).toEqual([]);
  });
});

describe.runIf(process.platform === 'win32')('the real PowerShell runner', () => {
  it('keeps Korean intact across the pipe’s chunks (many copied files)', async () => {
    // 300 KB is several 64 KB pipe reads; 65536 is no multiple of 3, so some
    // 3-byte character falls across a break between two of them.
    const out = await realRunPowershell(
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; '가' * 100000`,
      15_000,
    );
    expect(out.trim()).toBe('가'.repeat(100000));
  }, 20_000);
});
