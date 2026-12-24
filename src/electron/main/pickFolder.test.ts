import { describe, expect, it, vi } from 'vitest';
import { isAbsolute } from 'node:path';
import { nativePickerEnabled, pickFolder, sanitizeDefaultPath, PICK_PATH_MAX } from './pickFolder';

const ABS = process.platform === 'win32' ? 'D:\\work\\proj' : '/work/proj';

describe('nativePickerEnabled', () => {
  it('is off only for AIE_NATIVE_FOLDER_PICKER=0', () => {
    expect(nativePickerEnabled({})).toBe(true);
    expect(nativePickerEnabled({ AIE_NATIVE_FOLDER_PICKER: '1' })).toBe(true);
    expect(nativePickerEnabled({ AIE_NATIVE_FOLDER_PICKER: '0' })).toBe(false);
  });
});

describe('sanitizeDefaultPath', () => {
  it('keeps a plain absolute path', () => {
    expect(isAbsolute(ABS)).toBe(true);
    expect(sanitizeDefaultPath(ABS)).toBe(ABS);
    expect(sanitizeDefaultPath(`  ${ABS}  `)).toBe(ABS);
  });
  it('drops anything else', () => {
    expect(sanitizeDefaultPath(undefined)).toBeUndefined();
    expect(sanitizeDefaultPath(42)).toBeUndefined();
    expect(sanitizeDefaultPath({ a: 1 })).toBeUndefined();
    expect(sanitizeDefaultPath('')).toBeUndefined();
    expect(sanitizeDefaultPath('relative\\dir')).toBeUndefined();
    expect(sanitizeDefaultPath('..\\x')).toBeUndefined();
    expect(sanitizeDefaultPath(`${ABS}\0x`)).toBeUndefined();
    expect(sanitizeDefaultPath(ABS + 'a'.repeat(PICK_PATH_MAX))).toBeUndefined();
  });
  it('drops UNC and device paths (a dialog must not start on another machine)', () => {
    expect(sanitizeDefaultPath('\\\\server\\share\\dir')).toBeUndefined();
    expect(sanitizeDefaultPath('//server/share/dir')).toBeUndefined();
    expect(sanitizeDefaultPath('\\\\?\\C:\\dir')).toBeUndefined();
    expect(sanitizeDefaultPath('\\\\.\\pipe\\x')).toBeUndefined();
    expect(sanitizeDefaultPath('  \\\\server\\share')).toBeUndefined();
  });
});

describe('pickFolder', () => {
  const deps = (r: { canceled: boolean; filePaths: string[] }, env: NodeJS.ProcessEnv = {}) => {
    const showOpenDialog = vi.fn(async () => r);
    return { showOpenDialog, env };
  };

  it('opens a directory dialog at the given start path and returns the choice', async () => {
    const d = deps({ canceled: false, filePaths: [ABS] });
    expect(await pickFolder(ABS, d)).toBe(ABS);
    expect(d.showOpenDialog).toHaveBeenCalledWith({ properties: ['openDirectory'], defaultPath: ABS });
  });
  it('leaves defaultPath out when the argument is invalid', async () => {
    const d = deps({ canceled: false, filePaths: [ABS] });
    await pickFolder('not-absolute', d);
    expect(d.showOpenDialog).toHaveBeenCalledWith({ properties: ['openDirectory'] });
  });
  it('returns null on cancel or an empty selection', async () => {
    expect(await pickFolder(undefined, deps({ canceled: true, filePaths: [] }))).toBeNull();
    expect(await pickFolder(undefined, deps({ canceled: false, filePaths: [] }))).toBeNull();
  });
  it('returns undefined without opening a dialog when switched off', async () => {
    const d = deps({ canceled: false, filePaths: [ABS] }, { AIE_NATIVE_FOLDER_PICKER: '0' });
    expect(await pickFolder(ABS, d)).toBeUndefined();
    expect(d.showOpenDialog).not.toHaveBeenCalled();
  });
});

describe('pickFolder: one dialog at a time', () => {
  it('a call made while a dialog is open gets the same pending answer, with no second dialog', async () => {
    let finish: (r: { canceled: boolean; filePaths: string[] }) => void = () => {};
    const showOpenDialog = vi.fn(() => new Promise<{ canceled: boolean; filePaths: string[] }>((r) => { finish = r; }));
    const d = { showOpenDialog, env: {} };
    const first = pickFolder(ABS, d);
    const second = pickFolder('C:\\other', d);
    expect(second).toBe(first);
    expect(showOpenDialog).toHaveBeenCalledTimes(1);
    finish({ canceled: false, filePaths: [ABS] });
    expect(await first).toBe(ABS);
    expect(await second).toBe(ABS);
  });

  it('after it closed (chosen, cancelled or failed) the next call opens a new dialog', async () => {
    const showOpenDialog = vi.fn()
      .mockResolvedValueOnce({ canceled: true, filePaths: [] })
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ canceled: false, filePaths: [ABS] });
    const d = { showOpenDialog, env: {} };
    expect(await pickFolder(undefined, d)).toBeNull();
    await expect(pickFolder(undefined, d)).rejects.toThrow('boom');
    expect(await pickFolder(undefined, d)).toBe(ABS);
    expect(showOpenDialog).toHaveBeenCalledTimes(3);
  });

  it('a UNC start path is left out of the dialog options', async () => {
    const showOpenDialog = vi.fn(async () => ({ canceled: true, filePaths: [] as string[] }));
    await pickFolder('\\\\server\\share', { showOpenDialog, env: {} });
    expect(showOpenDialog).toHaveBeenCalledWith({ properties: ['openDirectory'] });
  });
});
