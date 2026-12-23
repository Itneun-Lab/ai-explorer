import { describe, expect, it } from 'vitest';
import { installerNameOf, isNewer, parseRelease, parseSha256, RELEASES_PAGE, updateSource } from './release';

const github = updateSource({});
const DL = 'https://github.com/Itneun-Lab/ai-explorer/releases/download/v3.5.78/';
const answer = (over: Record<string, unknown> = {}) => ({
  tag_name: 'v3.5.78', draft: false, prerelease: false,
  html_url: 'https://github.com/Itneun-Lab/ai-explorer/releases/tag/v3.5.78',
  assets: [
    { name: 'AIExplorer-Setup-3.5.78-x64.exe', browser_download_url: `${DL}AIExplorer-Setup-3.5.78-x64.exe`, size: 100 },
    { name: 'AIExplorer-Setup-3.5.78-x64.exe.sha256', browser_download_url: `${DL}AIExplorer-Setup-3.5.78-x64.exe.sha256`, size: 98 },
  ],
  ...over,
});

describe('isNewer', () => {
  it('compares by number, not by text', () => {
    expect(isNewer('3.5.100', '3.5.78')).toBe(true);
    expect(isNewer('3.10.0', '3.9.9')).toBe(true);
    expect(isNewer('3.5.78', '3.5.78')).toBe(false);
    expect(isNewer('3.5.77', '3.5.78')).toBe(false);
  });
  it('a test version is older than its final', () => {
    expect(isNewer('3.5.78', '3.5.78-rc.1')).toBe(true);
    expect(isNewer('3.5.78-rc.1', '3.5.78')).toBe(false);
  });
  it('is false for anything that is not a version', () => {
    expect(isNewer('latest', '3.5.78')).toBe(false);
    expect(isNewer('9.9.9', '')).toBe(false);
  });
});

describe('updateSource', () => {
  it('is GitHub unless the test address is on this PC', () => {
    expect(github.test).toBe(false);
    expect(updateSource({ AI_EXPLORER_UPDATE_URL: 'https://evil.example/latest' })).toMatchObject({ apiUrl: github.apiUrl, test: false });
    expect(updateSource({ AI_EXPLORER_UPDATE_URL: 'http://127.0.0.1.evil.example/x' }).test).toBe(false);
    expect(updateSource({ AI_EXPLORER_UPDATE_URL: 'http://127.0.0.1:8080/latest' })).toMatchObject({ apiUrl: 'http://127.0.0.1:8080/latest', test: true });
  });
});

describe('parseRelease', () => {
  it('reads a release with an installer and its hash', () => {
    expect(parseRelease(answer(), github)).toMatchObject({
      version: '3.5.78', installerName: installerNameOf('3.5.78'), size: 100,
      pageUrl: 'https://github.com/Itneun-Lab/ai-explorer/releases/tag/v3.5.78',
    });
  });
  it('is null while files are missing, and for drafts and test versions', () => {
    expect(parseRelease(answer({ assets: answer().assets.slice(0, 1) }), github)).toBeNull();
    expect(parseRelease(answer({ draft: true }), github)).toBeNull();
    expect(parseRelease(answer({ prerelease: true }), github)).toBeNull();
    expect(parseRelease(answer({ tag_name: 'v3.5.78-rc.1' }), github)).toBeNull();
    expect(parseRelease(null, github)).toBeNull();
    expect(parseRelease({ message: 'Not Found' }, github)).toBeNull();
  });
  it('refuses files kept anywhere but this repository', () => {
    const assets = answer().assets.map((a) => ({ ...a, browser_download_url: a.browser_download_url.replace('Itneun-Lab', 'someone') }));
    expect(parseRelease(answer({ assets }), github)).toBeNull();
  });
  it('opens the releases page when the page address is not ours', () => {
    expect(parseRelease(answer({ html_url: 'javascript:alert(1)' }), github)?.pageUrl).toBe(RELEASES_PAGE);
  });
});

describe('parseSha256', () => {
  const h = 'A'.repeat(64);
  it('reads the usual forms', () => {
    expect(parseSha256(h, 'x.exe')).toBe('a'.repeat(64));
    expect(parseSha256(`\uFEFF${h}  x.exe\r\n`, 'x.exe')).toBe('a'.repeat(64));
    expect(parseSha256(`${h} *x.exe\n`, 'x.exe')).toBe('a'.repeat(64));
  });
  it('is null for another file, or no hash', () => {
    expect(parseSha256(`${h}  y.exe`, 'x.exe')).toBeNull();
    expect(parseSha256('<html>', 'x.exe')).toBeNull();
  });
});
