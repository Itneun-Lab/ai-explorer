// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WorkMark from './WorkMark.svelte';
import { workStateStore } from '../stores/workStateStore.svelte';

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  workStateStore.apply({ full: true, items: [] });
});
afterEach(async () => {
  if (comp) await unmount(comp);
  comp = null;
  host.remove();
});

describe('WorkMark', () => {
  it('an unfinished claude stop shows the ring at once, and nothing of it once finished', () => {
    comp = mount(WorkMark, { target: host, props: { sid: 'a' } });
    workStateStore.apply({ items: [{ id: 'a', state: 'done', since: 5, runMs: 4000, background: 1, unfinished: true }] });
    flushSync();
    expect(host.innerHTML).toContain('백그라운드');
    workStateStore.apply({ items: [{ id: 'a', state: 'done', since: 5, runMs: 4000 }] });
    flushSync();
    expect(host.innerHTML).not.toContain('백그라운드');
  });
});
