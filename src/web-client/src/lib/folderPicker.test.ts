import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hostPickFolder, lastPickParent, parentFolder, saveLastPick, startFolder } from './folderPicker';

beforeEach(() => { window.localStorage.clear(); });
afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
  delete (globalThis as { aiExplorerHost?: unknown }).aiExplorerHost;
});

describe('parentFolder', () => {
  it('handles Windows and POSIX paths', () => {
    expect(parentFolder('D:\\github\\foo')).toBe('D:\\github');
    expect(parentFolder('D:\\github\\foo\\')).toBe('D:\\github');
    expect(parentFolder('D:\\github')).toBe('D:\\');
    expect(parentFolder('D:\\')).toBe('D:\\');
    expect(parentFolder('/home/me/foo')).toBe('/home/me');
    expect(parentFolder('/home')).toBe('/');
    expect(parentFolder('/')).toBe('/');
    expect(parentFolder('relative')).toBe('');
  });
});

describe('last pick', () => {
  it('starts at the parent of the last picked folder', () => {
    expect(lastPickParent()).toBeUndefined();
    saveLastPick('D:\\github\\foo');
    expect(lastPickParent()).toBe('D:\\github');
  });
  it('prefers a given initial and ignores blank ones', () => {
    saveLastPick('D:\\github\\foo');
    expect(startFolder('C:\\x')).toBe('C:\\x');
    expect(startFolder('  ')).toBe('D:\\github');
    expect(startFolder(undefined)).toBe('D:\\github');
  });
  it('survives a broken localStorage', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    expect(() => saveLastPick('D:\\a\\b')).not.toThrow();
    expect(lastPickParent()).toBeUndefined();
  });
});

describe('hostPickFolder', () => {
  it('is null without the host API and wraps pickFolder with it', async () => {
    expect(hostPickFolder()).toBeNull();
    (globalThis as { aiExplorerHost?: unknown }).aiExplorerHost = { app: { getInfo: () => undefined } };
    expect(hostPickFolder()).toBeNull();
    const pickFolder = vi.fn(async () => 'D:\\x');
    (globalThis as { aiExplorerHost?: unknown }).aiExplorerHost = { app: { pickFolder } };
    expect(await hostPickFolder()?.('C:\\start')).toBe('D:\\x');
    expect(pickFolder).toHaveBeenCalledWith('C:\\start');
  });
});
