// Which terminal takes the keyboard as it appears: the one the user is on,
// never one that opens in the background or while a text field has it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    rows = 24; cols = 80; textarea: HTMLTextAreaElement | undefined;
    buffer = { active: { type: 'normal' }, onBufferChange: () => ({ dispose() {} }) };
    modes = { mouseTrackingMode: 'none' };
    parser = { registerOscHandler: () => ({ dispose() {} }) };
    open(el: HTMLElement): void { this.textarea = document.createElement('textarea'); el.appendChild(this.textarea); }
    loadAddon(): void {} attachCustomKeyEventHandler(): void {} attachCustomWheelEventHandler(): void {}
    onBell() { return { dispose() {} }; } onData() { return { dispose() {} }; }
    write(_d: string, cb?: () => void): void { cb?.(); }
    scrollToBottom(): void {} refresh(): void {} resize(): void {} dispose(): void {}
  },
}));
const addon = vi.hoisted(() => class {
  proposeDimensions(): undefined { return undefined; } onContextLoss() { return { dispose() {} }; } dispose(): void {}
});
vi.mock('@xterm/addon-fit', () => ({ FitAddon: addon }));
vi.mock('@xterm/addon-search', () => ({ SearchAddon: addon }));
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: addon }));
vi.mock('../stores/wsStore.svelte', () => ({ wsStore: { client: () => ({ send() {}, subscribe: () => () => {} }) } }));

import Pane from './Pane.svelte';
import GroupSlot from './GroupSlot.svelte';
import { stubHost, unstubHost } from '../testHost';
import { layoutStore, type PaneId } from '../stores/layoutStore.svelte';
import { sessionsStore } from '../stores/sessionsStore.svelte';
import { groupsStore } from '../stores/groupsStore.svelte';
import { groupUi } from '../groups/groupUi.svelte';
import type { SessionRow } from '../api/types';

const LEFT: PaneId = 'pane-top-left';
const RIGHT: PaneId = 'pane-top-right';
const row = (id: string, paneId: PaneId): SessionRow => ({
  id, tool: 'claude', cwd: 'D:\\work', command: null, profile: null, paneId, tabLabel: id,
  cliSessionId: null, status: 'running', exitCode: null, createdAt: 1, lastSeenAt: 1, closedAt: null, pinnedAt: null,
  groupId: null, groupSlot: null,
});

let up: ReturnType<typeof mount>[] = [];
const pane = (paneId: PaneId): void => { up.push(mount(Pane, { target: document.body, props: { paneId } })); flushSync(); };
/** The tab whose terminal has the keyboard. */
const keyboard = (): string | null =>
  document.activeElement?.closest('.terminal-container')?.closest('[data-term-sid]')?.getAttribute('data-term-sid') ?? null;
const opens = (id: string, paneId: PaneId): void => { sessionsStore.sessions = [...sessionsStore.sessions, row(id, paneId)]; flushSync(); };
const shows = (paneId: PaneId, id: string | null): void => { layoutStore.setActive(paneId, id); flushSync(); };
const textField = (): HTMLInputElement => { const i = document.createElement('input'); document.body.appendChild(i); i.focus(); return i; };

beforeEach(() => {
  document.body.innerHTML = '';
  stubHost();
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  sessionsStore.sessions = [];
  layoutStore.setMode('four');
  layoutStore.activeByPane = {};
  layoutStore.focusedPaneId = null;
  layoutStore.maximizedPaneId = null;
  groupUi.renaming = null;
});
afterEach(() => {
  for (const c of up) void unmount(c);
  up = [];
  unstubHost();
  vi.unstubAllGlobals();
});

describe('Pane: the keyboard and a terminal that appears', () => {
  it('a tab opened behind the one being typed into does not take it', () => {
    pane(LEFT); pane(RIGHT);
    layoutStore.setFocused(LEFT);
    opens('a', LEFT); shows(LEFT, 'a');
    expect(keyboard()).toBe('a');
    opens('behind', LEFT);
    expect(keyboard()).toBe('a');
    opens('other', RIGHT); shows(RIGHT, 'other');
    expect(keyboard()).toBe('a');
  });

  it('a new tab the user opened takes it, whichever comes first: its row or its being shown', () => {
    pane(LEFT);
    layoutStore.setFocused(LEFT);
    opens('a', LEFT); shows(LEFT, 'a');
    expect(keyboard()).toBe('a');
    shows(LEFT, 'b'); opens('b', LEFT);
    expect(keyboard()).toBe('b');
  });

  it('moving between tabs and panes keeps the same terminals', () => {
    pane(LEFT); pane(RIGHT);
    layoutStore.setFocused(LEFT);
    opens('a', LEFT); opens('b', LEFT); shows(LEFT, 'a');
    const made = [...document.querySelectorAll('.terminal-container textarea')];
    expect(made.length).toBeGreaterThan(1);
    shows(LEFT, 'b');
    layoutStore.setFocused(RIGHT); flushSync();
    layoutStore.setFocused(LEFT); flushSync();
    expect(keyboard()).toBe('b');
    expect([...document.querySelectorAll('.terminal-container textarea')]).toEqual(made);
    expect(made.every((t) => t.isConnected)).toBe(true);
  });

  it('a terminal made anew leaves a text field alone', () => {
    pane(LEFT);
    layoutStore.setFocused(LEFT);
    shows(LEFT, 'a');
    const field = textField();
    opens('a', LEFT);
    expect(document.activeElement).toBe(field);
  });

  it('before any pane was clicked (the app just started) the shown tab takes it', () => {
    pane(LEFT); pane(RIGHT);
    opens('a', LEFT); shows(LEFT, 'a');
    expect(keyboard()).toBe('a');
    opens('b', RIGHT); shows(RIGHT, 'b');
    expect(keyboard()).toBe('a');
    opens('a2', LEFT);
    expect(keyboard()).toBe('a');
    shows(LEFT, 'a2');
    expect(keyboard()).toBe('a2');
    const field = textField();
    shows(LEFT, 'a');
    expect(document.activeElement).toBe(field);
  });
});

describe('layoutStore.show: a tab the user asked for from outside its pane', () => {
  it('gets the keyboard, unless its pane is hidden', () => {
    pane(LEFT); pane(RIGHT);
    layoutStore.setFocused(LEFT);
    opens('a', LEFT); shows(LEFT, 'a');
    opens('b', RIGHT);
    layoutStore.show(RIGHT, 'b'); flushSync();
    expect(keyboard()).toBe('b');
    layoutStore.setFocused(LEFT); layoutStore.toggleMaximize(LEFT); flushSync();
    opens('c', RIGHT);
    layoutStore.show(RIGHT, 'c'); flushSync();
    expect(layoutStore.getActive(RIGHT)).toBe('c');
    expect(keyboard()).toBe('a');
  });
});

describe('GroupSlot: the keyboard and a terminal that appears', () => {
  const slot = (current: boolean): void => {
    up.push(mount(GroupSlot, { target: document.body, props: { session: row('s', LEFT), groupId: null, layout: null, slot: 0, current } }));
    flushSync();
  };
  it('the shown screen\'s takes it, another screen\'s does not', () => {
    slot(false);
    expect(keyboard()).toBeNull();
    slot(true);
    expect(keyboard()).toBe('s');
  });
  it('in a shown group only the focused slot\'s does', () => {
    groupsStore.focusedSlot = 0;
    const at = (id: string, n: number): void => {
      up.push(mount(GroupSlot, { target: document.body, props: { session: { ...row(id, LEFT), groupId: 'g', groupSlot: n }, groupId: 'g', layout: 'two', slot: n, current: true } }));
      flushSync();
    };
    at('first', 0);
    expect(keyboard()).toBe('first');
    at('second', 1);
    expect(keyboard()).toBe('first');
  });
  it('not while a group name is typed', () => {
    groupUi.renaming = 'g';
    slot(true);
    expect(keyboard()).toBeNull();
  });
});
