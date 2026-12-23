import { afterEach, describe, expect, it } from 'vitest';
import { decodeFileUri, extractPathsFromClipboardData, quotePaths } from './clipboardPaths';

function transfer(init: { uriList?: string; files?: File[] }): DataTransfer {
  return {
    files: init.files ?? [],
    getData: (k: string) => (k === 'text/uri-list' ? init.uriList ?? '' : ''),
  } as unknown as DataTransfer;
}

afterEach(() => {
  delete (window as unknown as Record<string, unknown>)['aiExplorerHost'];
});

describe('decodeFileUri', () => {
  it('turns a Windows file URI into a backslash path and decodes escapes', () => {
    expect(decodeFileUri('file:///C:/My%20Docs/a%EA%B0%80.txt')).toBe('C:\\My Docs\\a가.txt');
  });

  it('keeps a POSIX path rooted', () => {
    expect(decodeFileUri('file:///home/me/x')).toBe('/home/me/x');
  });

  it('returns the undecoded path when an escape is malformed', () => {
    expect(decodeFileUri('file:///C:/100%/x')).toBe('C:\\100%\\x');
  });
});

describe('quotePaths', () => {
  it('double-quotes each path and separates with a space', () => {
    expect(quotePaths(['C:\\a b', 'D:\\c'])).toBe('"C:\\a b" "D:\\c"');
  });
});

describe('extractPathsFromClipboardData', () => {
  it('is empty without clipboard data or file references', () => {
    expect(extractPathsFromClipboardData(null)).toEqual([]);
    expect(extractPathsFromClipboardData(transfer({}))).toEqual([]);
  });

  it('reads file:// lines from text/uri-list, skipping comments and other schemes', () => {
    const list = '# copied\r\nfile:///C:/a.txt\r\nhttps://example.com/x\r\n\r\nfile:///D:/b%20c.txt';
    expect(extractPathsFromClipboardData(transfer({ uriList: list }))).toEqual(['C:\\a.txt', 'D:\\b c.txt']);
  });

  it('prefers the Electron bridge (webUtils.getPathForFile) when it yields paths', () => {
    (window as unknown as Record<string, unknown>)['aiExplorerHost'] = {
      app: { getPathForFile: (f: File) => (f.name === 'bad' ? '' : `C:\\files\\${f.name}`) },
    };
    const files = [new File([''], 'one.txt'), new File([''], 'bad'), new File([''], 'two.txt')];
    expect(extractPathsFromClipboardData(transfer({ files, uriList: 'file:///Z:/ignored.txt' })))
      .toEqual(['C:\\files\\one.txt', 'C:\\files\\two.txt']);
  });

  it('falls back to the uri list when the bridge yields nothing or throws', () => {
    (window as unknown as Record<string, unknown>)['aiExplorerHost'] = {
      app: { getPathForFile: () => { throw new Error('no'); } },
    };
    expect(extractPathsFromClipboardData(transfer({ files: [new File([''], 'x')], uriList: 'file:///C:/y.txt' })))
      .toEqual(['C:\\y.txt']);
  });
});
