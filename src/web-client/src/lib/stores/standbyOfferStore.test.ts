import { stubHost } from '../testHost';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { HttpClient } from '../api/httpClient';
import type { SessionRow, StandbyAcceptResult } from '../api/types';
import { layoutStore, type PaneId } from './layoutStore.svelte';
import { sessionsStore } from './sessionsStore.svelte';
import { settingsStore } from './settingsStore.svelte';
import { standbyOfferStore as store } from './standbyOfferStore.svelte';

const TL: PaneId = 'pane-top-left';
const TR: PaneId = 'pane-top-right';
const BL: PaneId = 'pane-bottom-left';

function sess(id: string, paneId: PaneId, status: 'running' | 'orphaned' = 'running'): SessionRow {
  return { id, tool: 'claude', cwd: '/x', paneId, status, standbyAt: null, tabLabel: id } as unknown as SessionRow;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

let accept: MockInstance<HttpClient['acceptStandbyOffer']>;
let dismiss: MockInstance<HttpClient['dismissStandbyOffer']>;

beforeEach(() => {
  stubHost();
  accept = vi.spyOn(HttpClient.prototype, 'acceptStandbyOffer');
  dismiss = vi.spyOn(HttpClient.prototype, 'dismissStandbyOffer').mockResolvedValue(undefined);
  settingsStore.idleSuspendEnabled = true;
  settingsStore.idleSuspendMode = 'confirm';
  settingsStore.screenStyle = 'panes';
  layoutStore.mode = 'four';
  layoutStore.activeByPane = { [TL]: 'mine', [TR]: 'tr-old', [BL]: 'bl-old' };
  layoutStore.focusedPaneId = TL;
  layoutStore.maximizedPaneId = null;
  sessionsStore.sessions = [
    sess('mine', TL), sess('tr-old', TR), sess('bl-old', BL), sess('A', TR), sess('B', BL),
  ];
  store.viewing = null;
  store.apply({ t: 'standby-offers', items: [{ id: 'A', since: 1 }, { id: 'B', since: 2 }] });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('standbyOfferStore', () => {
  it('lists offers only for running tabs, and only under 확인 후', () => {
    expect(store.shown.map((o) => o.id)).toEqual(['A', 'B']);
    sessionsStore.sessions = sessionsStore.sessions.filter((s) => s.id !== 'B');
    expect(store.shown.map((o) => o.id)).toEqual(['A']);
    settingsStore.idleSuspendMode = 'auto';
    expect(store.shown).toEqual([]);
  });

  it('보기 then 대기 적용: back to where the user was, even when the withdrawal arrives first', async () => {
    const reply = deferred<StandbyAcceptResult>();
    accept.mockReturnValue(reply.promise);
    store.view('A');
    expect(layoutStore.getActive(TR)).toBe('A');
    expect(layoutStore.focusedPaneId).toBe(TR);

    const done = store.accept('A');
    expect(accept).toHaveBeenCalledWith('A', 1);
    store.apply({ t: 'standby-offers', items: [{ id: 'B', since: 2 }] }); // stream before the reply
    reply.resolve({ ok: true });
    await done;

    expect(layoutStore.getActive(TR)).toBe('tr-old');
    expect(layoutStore.focusedPaneId).toBe(TL);
    expect(store.viewing).toBeNull();
  });

  it('보기 on another tab while 대기 적용 is pending: the late reply does not pull the user back', async () => {
    const reply = deferred<StandbyAcceptResult>();
    accept.mockReturnValue(reply.promise);
    store.view('A');
    const done = store.accept('A');
    store.view('B'); // A's place is given back first, then B is shown
    expect(layoutStore.getActive(TR)).toBe('tr-old');
    expect(layoutStore.getActive(BL)).toBe('B');
    reply.resolve({ ok: true });
    await done;
    expect(layoutStore.getActive(BL)).toBe('B');
    expect(layoutStore.focusedPaneId).toBe(BL);
    expect(store.viewing?.id).toBe('B');
  });

  it('돌아가기 does not move a user who went to work in another pane', async () => {
    store.view('A');
    layoutStore.setFocused(BL);
    await store.dismiss('A');
    expect(dismiss).toHaveBeenCalledWith('A', 1);
    expect(layoutStore.focusedPaneId).toBe(BL);
    expect(layoutStore.getActive(TR)).toBe('A');
    expect(store.viewing).toBeNull();
  });

  it('waits while a 한글 syllable is being composed', async () => {
    const stop = store.watchComposition(document);
    try {
      document.dispatchEvent(new Event('compositionstart'));
      await store.accept('A');
      expect(accept).not.toHaveBeenCalled();
      document.dispatchEvent(new Event('compositionend'));
      accept.mockResolvedValue({ ok: true });
      await store.accept('A');
      expect(accept).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it('follows the earlier tab when a schedule reopens it under a new id', () => {
    layoutStore.activeByPane = { ...layoutStore.activeByPane, [TR]: 'old' };
    store.view('A');
    store.replaced('old', 'new');
    const b = store.viewing?.back;
    expect(b?.kind === 'panes' ? b.prevActive : null).toBe('new');
    store.replaced('A', 'A2');
    expect(store.viewing).toBeNull();
  });

  it('a withdrawal of the viewed tab\'s offer (it is in use now) forgets the way back', () => {
    store.view('A');
    store.apply({ t: 'standby-offers', items: [{ id: 'B', since: 2 }] });
    expect(store.viewing).toBeNull();
    expect(layoutStore.getActive(TR)).toBe('A');
  });
});
