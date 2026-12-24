import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, unmount, tick } from 'svelte';
import FolderPickerModal from './FolderPickerModal.svelte';
import { stubHost, unstubHost } from '../testHost';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

const FS_LIST = JSON.stringify({ path: 'D:\\work', parent: 'D:\\', entries: [], drives: ['D:\\'], home: 'C:\\Users\\me' });

function setHostPick(pickFolder: (p?: string) => Promise<string | null | undefined>): void {
  const host = stubHost(() => ({ status: 200, body: FS_LIST }));
  (window as unknown as { aiExplorerHost: { app?: unknown } }).aiExplorerHost.app = { pickFolder };
  void host;
}

async function open(props: { initial?: string } = {}) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  mounted = mount(FolderPickerModal, { target: document.body, props: { ...props, onConfirm, onCancel } });
  for (let i = 0; i < 5; i++) { await Promise.resolve(); await tick(); }
  return { onConfirm, onCancel };
}

beforeEach(() => { document.body.innerHTML = ''; window.localStorage.clear(); });
afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  unstubHost();
  window.localStorage.clear();
});

describe('FolderPickerModal with the Electron host', () => {
  it('confirms with the path from the Windows dialog and draws no picker', async () => {
    const pick = vi.fn(async () => 'D:\\github\\proj');
    setHostPick(pick);
    const { onConfirm, onCancel } = await open();
    expect(onConfirm).toHaveBeenCalledWith('D:\\github\\proj');
    expect(onCancel).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(window.localStorage.getItem('aie.lastPickedFolder')).toBe('D:\\github\\proj');
  });

  it('cancels when the Windows dialog is cancelled', async () => {
    setHostPick(async () => null);
    const { onConfirm, onCancel } = await open();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('aie.lastPickedFolder')).toBeNull();
  });

  it('starts at initial, else at the parent of the last pick, else at the OS default', async () => {
    const pick = vi.fn(async () => null);
    setHostPick(pick);
    await open({ initial: 'C:\\given' });
    expect(pick).toHaveBeenLastCalledWith('C:\\given');
    unmount(mounted!); mounted = null;

    window.localStorage.setItem('aie.lastPickedFolder', 'D:\\github\\proj');
    await open();
    expect(pick).toHaveBeenLastCalledWith('D:\\github');
    unmount(mounted!); mounted = null;

    window.localStorage.clear();
    await open();
    expect(pick).toHaveBeenLastCalledWith(undefined);
  });

  it('shows the in-app picker when native picking is switched off', async () => {
    setHostPick(async () => undefined);
    const { onConfirm, onCancel } = await open();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('shows the in-app picker when the host call fails', async () => {
    setHostPick(async () => { throw new Error('forbidden'); });
    await open();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });
});

describe('FolderPickerModal without a host picker', () => {
  it('uses the in-app picker, starts at the last pick parent and remembers a confirm', async () => {
    const host = stubHost(() => ({ status: 200, body: FS_LIST }));
    window.localStorage.setItem('aie.lastPickedFolder', 'D:\\work\\old');
    const { onConfirm } = await open();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(host.request).toHaveBeenCalledWith('GET', '/api/fs/list?path=D%3A%5Cwork', undefined);
    const primary = document.querySelector<HTMLButtonElement>('button.primary')!;
    primary.click();
    expect(onConfirm).toHaveBeenCalledWith('D:\\work');
    expect(window.localStorage.getItem('aie.lastPickedFolder')).toBe('D:\\work');
  });

  it('starts at the roots when the remembered folder is gone, with no error', async () => {
    const ROOTS = JSON.stringify({ path: '', parent: null, entries: [{ name: 'D:\\', path: 'D:\\' }], drives: ['D:\\'], home: 'C:\\Users\\me' });
    const host = stubHost((_m: string, url: string) => url.includes('path=')
      ? { status: 404, body: JSON.stringify({ error: 'cannot stat: ENOENT' }) }
      : { status: 200, body: ROOTS });
    window.localStorage.setItem('aie.lastPickedFolder', 'D:\\gone\\old');
    await open();
    expect(host.request).toHaveBeenCalledWith('GET', '/api/fs/list?path=D%3A%5Cgone', undefined);
    expect(host.request).toHaveBeenLastCalledWith('GET', '/api/fs/list', undefined);
    expect(document.querySelector('.hint.error')).toBeNull();
  });

  it('keeps the error for a given initial folder that is gone', async () => {
    stubHost(() => ({ status: 404, body: JSON.stringify({ error: 'cannot stat: ENOENT' }) }));
    await open({ initial: 'D:\\gone' });
    expect(document.querySelector('.hint.error')).not.toBeNull();
  });
});
