import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mount, unmount, tick } from 'svelte';
import AboutModal from './AboutModal.svelte';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

beforeEach(() => {
  document.body.innerHTML = '';
  (globalThis as { aiExplorerHost?: unknown }).aiExplorerHost = {
    app: {
      getInfo: async () => ({
        appVersion: '3.0.0-test',
        electronVersion: '35.1.2',
        nodeVersion: '20.10.0',
        chromeVersion: '128.0.0.0',
        platform: 'win32',
        arch: 'x64',
      }),
      openExternal: async () => undefined,
    },
  };
});

afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  delete (globalThis as { aiExplorerHost?: unknown }).aiExplorerHost;
});

describe('AboutModal', () => {
  it('renders app + electron + node + platform from aiExplorerHost.app.getInfo', async () => {
    mounted = mount(AboutModal, {
      target: document.body,
      props: { onClose: () => undefined },
    });
    // Wait for onMount + the async getInfo promise + Svelte re-render
    await Promise.resolve();
    await Promise.resolve();
    await tick();
    const text = document.body.textContent ?? '';
    expect(text).toContain('v3.0.0-test');
    expect(text).toContain('Electron 35.1.2');
    expect(text).toContain('Node 20.10.0');
    expect(text).toContain('win32 (x64)');
  });
});
