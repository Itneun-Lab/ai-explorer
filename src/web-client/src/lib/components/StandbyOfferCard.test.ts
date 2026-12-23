import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import StandbyOfferCard from './StandbyOfferCard.svelte';
import { standbyOfferStore } from '../stores/standbyOfferStore.svelte';
import { sessionsStore } from '../stores/sessionsStore.svelte';
import { settingsStore } from '../stores/settingsStore.svelte';
import type { SessionRow } from '../api/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

const card = (): HTMLElement | null => document.querySelector('section.card');

beforeEach(() => {
  document.body.innerHTML = '';
  settingsStore.idleSuspendEnabled = true;
  settingsStore.idleSuspendMode = 'confirm';
  sessionsStore.sessions = [
    { id: 'a', tool: 'claude', status: 'running', tabLabel: 'K1', cwd: 'C:\\w' } as unknown as SessionRow,
  ];
  standbyOfferStore.offers = [{ id: 'a', since: Date.now() - 90_000 }];
});

afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  standbyOfferStore.offers = [];
  sessionsStore.sessions = [];
  settingsStore.idleSuspendEnabled = false;
  settingsStore.idleSuspendMode = 'auto';
});

describe('StandbyOfferCard — place', () => {
  it('sits under the title bar by default', () => {
    mounted = mount(StandbyOfferCard, { target: document.body });
    flushSync();
    expect(card()?.style.top).toBe('40px');
  });

  it('sits below the notice banners when given their offset', () => {
    mounted = mount(StandbyOfferCard, { target: document.body, props: { top: 152 } });
    flushSync();
    expect(card()?.style.top).toBe('152px');
    expect(card()?.style.maxHeight).toBe('calc(100vh - 168px)');
  });
});
