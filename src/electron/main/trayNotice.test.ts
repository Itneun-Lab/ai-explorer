import { describe, expect, it, vi } from 'vitest';
import { createTrayNotice, type TrayNoticeFs } from './trayNotice';

function memFs(initial: string[] = []): TrayNoticeFs & { files: Set<string> } {
  const files = new Set(initial);
  return { files, exists: (p) => files.has(p), write: (p) => { files.add(p); } };
}

describe('createTrayNotice', () => {
  it('shows once, then records it', () => {
    const fs = memFs();
    const show = vi.fn();
    const notice = createTrayNotice('C:\\cfg\\tray-notice-shown', show, fs);
    notice();
    notice();
    expect(show).toHaveBeenCalledTimes(1);
    expect(fs.files.has('C:\\cfg\\tray-notice-shown')).toBe(true);
  });

  it('stays quiet when it was already shown in an earlier run', () => {
    const show = vi.fn();
    createTrayNotice('m', show, memFs(['m']))();
    expect(show).not.toHaveBeenCalled();
  });

  it('does not record a notice that failed to show', () => {
    const fs = memFs();
    createTrayNotice('m', () => { throw new Error('no tray'); }, fs)();
    expect(fs.files.has('m')).toBe(false);
  });

  it('a marker that cannot be written does not break the close', () => {
    const show = vi.fn();
    const fs: TrayNoticeFs = { exists: () => false, write: () => { throw new Error('EACCES'); } };
    const notice = createTrayNotice('m', show, fs);
    expect(() => notice()).not.toThrow();
    notice();
    expect(show).toHaveBeenCalledTimes(1); // still once for this run
  });
});
