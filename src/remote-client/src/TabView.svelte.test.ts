import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { FakeSocket } from './fakeSocket';
import type { RemoteTab } from './types';

// No real xterm in jsdom (no canvas, no layout): a stand-in with the used surface.
const terms: FakeTerminal[] = [];
class FakeTerminal {
  opts: Record<string, unknown>;
  written: string[] = [];
  textarea: HTMLTextAreaElement | undefined;
  buffer = {
    active: { length: 0, getLine: (): undefined => undefined },
    onBufferChange: (): { dispose(): void } => ({ dispose(): void {} }),
  };
  disposed = false;
  constructor(opts: Record<string, unknown>) { this.opts = opts; terms.push(this); }
  open(el: HTMLElement): void { this.textarea = document.createElement('textarea'); el.appendChild(this.textarea); }
  resize(): void {}
  write(d: string, cb?: () => void): void { this.written.push(d); cb?.(); }
  reset(): void {}
  scrollToBottom(): void {}
  dispose(): void { this.disposed = true; }
  onData(): never { throw new Error('the remote screen must not listen for input'); }
}
vi.mock('@xterm/xterm', () => ({ Terminal: FakeTerminal }));

const { default: TabView } = await import('./TabView.svelte');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;
let fetchCalls: [string, RequestInit | undefined][];

const base: RemoteTab = {
  id: 't1', name: 'api 서버', tool: 'claude', ai: true, group: null,
  state: 'idle', canInstruct: true, canKeys: true, canEsc: true, reason: null, workAt: null,
};

function show(tab: Partial<RemoteTab> = {}, props: Record<string, unknown> = {}): void {
  mounted = mount(TabView, {
    target: document.body,
    props: {
      tab: { ...base, ...tab }, wide: false, mode: 'text',
      onMode: () => {}, onBack: () => {}, onEnded: () => {}, ...props,
    },
  });
  flushSync();
}

function respond(status: number, body: unknown): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    fetchCalls.push([url, init]);
    return new Response(JSON.stringify(body), { status });
  }));
}

const keyButtons = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('button.key')];
const sendButton = (): HTMLButtonElement | null => document.querySelector<HTMLButtonElement>('button.send');
const textarea = (): HTMLTextAreaElement | null => document.querySelector('textarea[aria-label="지시할 내용"]');
/** Until the fetch round trip has been rendered. */
const settle = async (check: () => void): Promise<void> => {
  await vi.waitFor(() => { flushSync(); check(); });
};

beforeEach(() => {
  document.body.innerHTML = '';
  terms.length = 0;
  fetchCalls = [];
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  vi.unstubAllGlobals();
});

describe('TabView — keys and instructions', () => {
  it('enables the key row when canKeys', () => {
    show();
    expect(keyButtons().map((b) => b.textContent?.trim())).toEqual(['Enter', 'Esc']);
    expect(keyButtons().every((b) => !b.disabled)).toBe(true);
  });

  it('disables the keys when neither canKeys nor canEsc', () => {
    show({ canKeys: false, canEsc: false });
    expect(keyButtons()).toHaveLength(2);
    expect(keyButtons().every((b) => b.disabled)).toBe(true);
  });

  it('while working only Esc is on, with a hint to stop the work', async () => {
    respond(200, { ok: true });
    show({ state: 'working', canKeys: false, canEsc: true, canInstruct: false, reason: '작업 중입니다. 끝난 뒤 보낼 수 있습니다' });
    expect(keyButtons().map((b) => b.disabled)).toEqual([true, false]);
    expect(document.body.textContent).toContain('Esc로 작업을 멈출 수 있습니다');
    keyButtons()[0]!.click();
    flushSync();
    expect(fetchCalls).toHaveLength(0);
    keyButtons()[1]!.click();
    await settle(() => expect(fetchCalls).toHaveLength(1));
    expect(JSON.parse(String(fetchCalls[0]![1]?.body))).toEqual({ key: 'esc' });
  });

  it('no stop hint when Esc is off', () => {
    show({ state: 'working', canKeys: false, canEsc: false });
    expect(document.body.textContent).not.toContain('Esc로 작업을 멈출 수 있습니다');
  });

  it('keeps the textarea editable but 보내기 off, with the reason, when !canInstruct', () => {
    show({ canInstruct: false, reason: '작업 중입니다. 끝난 뒤 보낼 수 있습니다' });
    const ta = textarea()!;
    expect(ta.readOnly).toBe(false);
    ta.value = '다음 지시';
    ta.dispatchEvent(new Event('input'));
    flushSync();
    expect(sendButton()!.disabled).toBe(true);
    expect(document.body.textContent).toContain('작업 중입니다. 끝난 뒤 보낼 수 있습니다');
  });

  it('a view-only tab has no textarea, only the reason', () => {
    show({ tool: 'shell', ai: false, canInstruct: false, canKeys: false, canEsc: false, reason: '보기만 하는 탭입니다' });
    expect(textarea()).toBeNull();
    expect(sendButton()).toBeNull();
    expect(document.body.textContent).toContain('보기만 하는 탭입니다');
  });

  it('in the input state the box takes the answer', async () => {
    respond(200, { ok: true });
    show({ state: 'input' });
    expect(document.body.textContent).toContain('고를 번호를 입력해 보내세요');
    expect(textarea()!.placeholder).toBe('번호 (한 글자)');
    const ta = textarea()!;
    ta.value = '1';
    ta.dispatchEvent(new Event('input'));
    flushSync();
    sendButton()!.click();
    await settle(() => expect(fetchCalls).toHaveLength(1));
    expect(fetchCalls[0]![0]).toContain('/instruct');
    expect(JSON.parse(String(fetchCalls[0]![1]?.body))).toEqual({ text: '1' });
  });

  it('does not show the answer hint otherwise', () => {
    show({ state: 'done' });
    expect(document.body.textContent).not.toContain('고를 번호를 입력해 보내세요');
  });

  it('clears the box after the server accepts', async () => {
    respond(200, { ok: true });
    show();
    const ta = textarea()!;
    ta.value = '테스트 돌려줘';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    sendButton()!.click();
    await settle(() => expect(textarea()!.value).toBe(''));
    expect(fetchCalls[0]![0]).toBe('/api/tabs/t1/instruct');
    expect(JSON.parse(String(fetchCalls[0]![1]?.body))).toEqual({ text: '테스트 돌려줘' });
    expect(textarea()!.value).toBe('');
  });

  it('keeps the text and shows the reason on 409', async () => {
    respond(409, { ok: false, reason: 'PC 입력창에 쓰다 만 글이 있습니다' });
    show();
    const ta = textarea()!;
    ta.value = '이어서 해';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    sendButton()!.click();
    await settle(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
    expect(textarea()!.value).toBe('이어서 해');
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('PC 입력창에 쓰다 만 글이 있습니다');
  });

  it('sends a key and shows a refusal', async () => {
    respond(409, { ok: false, reason: '작업 중입니다. 끝난 뒤 보낼 수 있습니다' });
    show();
    keyButtons()[1]!.click();
    await settle(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
    expect(fetchCalls[0]![0]).toBe('/api/tabs/t1/key');
    expect(JSON.parse(String(fetchCalls[0]![1]?.body))).toEqual({ key: 'esc' });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('작업 중');
  });

  it('cannot send an empty instruction', () => {
    show({ id: 'empty' });
    expect(sendButton()!.disabled).toBe(true);
  });

  it('keeps an unsent instruction when the tab is opened again', () => {
    show({ id: 'draft' });
    const ta = textarea()!;
    ta.value = '나중에 보낼 글';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    unmount(mounted!);
    show({ id: 'draft' });
    expect(textarea()!.value).toBe('나중에 보낼 글');
  });
});

describe('TabView — screen', () => {
  it('opens a read-only terminal and the tab screen socket, and sends nothing', () => {
    show();
    expect(terms).toHaveLength(1);
    expect(terms[0]!.opts.disableStdin).toBe(true);
    expect(terms[0]!.textarea?.readOnly).toBe(true);
    const ws = FakeSocket.last();
    expect(ws.url).toBe(`ws://${location.host}/api/tabs/t1/screen`);
    ws.open();
    ws.emit({ t: 'size', cols: 100, rows: 30 });
    ws.emit({ t: 'data', d: 'hi' });
    ws.emit({ t: 'ready' });
    expect(terms[0]!.written).toEqual(['hi']);
    expect(ws.sent).toEqual([]);
  });

  it('shows the drop line while reconnecting', () => {
    show();
    FakeSocket.last().drop();
    flushSync();
    expect(document.body.textContent).toContain('연결 끊김 · 다시 연결 중');
  });

  it('reconnects at once when the network comes back or the page is shown again', () => {
    show();
    FakeSocket.last().drop();
    window.dispatchEvent(new Event('online'));
    expect(FakeSocket.all).toHaveLength(2);
    FakeSocket.last().drop();
    document.dispatchEvent(new Event('visibilitychange')); // jsdom: visible
    expect(FakeSocket.all).toHaveLength(3);
  });

  it('no longer listens for the network once it goes away', () => {
    show();
    FakeSocket.last().drop();
    unmount(mounted!);
    mounted = null;
    window.dispatchEvent(new Event('online'));
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('tells the app when the tab ended', () => {
    const onEnded = vi.fn();
    show({}, { onEnded });
    FakeSocket.last().emit({ t: 'ended' });
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  it('closes the socket and the terminal when it goes away', () => {
    show();
    const ws = FakeSocket.last();
    unmount(mounted!);
    mounted = null;
    expect(ws.closedByClient).toBe(true);
    expect(terms[0]!.disposed).toBe(true);
  });

  it('shows a back button only on narrow screens', () => {
    show({}, { wide: true });
    expect(document.querySelector('button.back')).toBeNull();
    unmount(mounted!);
    show({}, { wide: false });
    expect(document.querySelector('button.back')).not.toBeNull();
  });

  it('switches between 글 and 원본', () => {
    const onMode = vi.fn();
    show({}, { mode: 'text', onMode });
    const toggle = document.querySelector<HTMLButtonElement>('button.mode')!;
    expect(toggle.textContent?.trim()).toBe('원본');
    toggle.click();
    expect(onMode).toHaveBeenCalledWith('raw');
  });

  it('keeps the screen when the list sends the same tab again (new object, new state)', () => {
    // Every tabs message replaces the list, so the tab prop is a new object each time.
    const props = $state({
      tab: { ...base } as RemoteTab, wide: false, mode: 'text' as const,
      onMode: () => {}, onBack: () => {}, onEnded: () => {},
    });
    mounted = mount(TabView, { target: document.body, props });
    flushSync();
    const ws = FakeSocket.last();
    ws.emit({ t: 'data', d: 'kept' });

    props.tab = { ...base, state: 'done', canKeys: false, canEsc: false };
    flushSync();

    expect(FakeSocket.all).toHaveLength(1);
    expect(ws.closedByClient).toBe(false);
    expect(terms).toHaveLength(1);
    expect(terms[0]!.disposed).toBe(false);
    // The new prop values still show.
    expect(document.body.textContent).toContain('✓ 끝남');
    expect([...document.querySelectorAll<HTMLButtonElement>('button.key')].every((b) => b.disabled)).toBe(true);
  });
});

describe('TabView — the user leaves the tab before the PC answers', () => {
  const type = (v: string): void => {
    textarea()!.value = v;
    textarea()!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
  };
  /** As App does: `tab` is read from the parent, and a new view per tab id. */
  const parent: { current: RemoteTab | null } = { current: null };
  function go(id: string | null): void {
    if (mounted) { unmount(mounted); mounted = null; }
    parent.current = id === null ? null : { ...base, id };
    if (id === null) return;
    mounted = mount(TabView, {
      target: document.body,
      props: { get tab() { return parent.current!; }, wide: true, mode: 'text', onMode: () => {}, onBack: () => {}, onEnded: () => {} },
    });
    flushSync();
  }
  let answer: (ok: boolean) => Promise<void>;
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((res) => {
      answer = async (ok) => {
        res(new Response(JSON.stringify(ok ? { ok: true } : { error: 'busy' }), { status: ok ? 200 : 409 }));
        await new Promise((r) => setTimeout(r, 20));
        flushSync();
      };
    })));
  });

  it('for another tab: that tab keeps its draft, the sent text is gone', async () => {
    go('dB'); type('B 초안');
    go('dA'); type('A에 보낸 지시');
    sendButton()!.click(); flushSync();
    go('dB');
    await answer(true);
    expect(textarea()!.value).toBe('B 초안');
    go('dA');
    expect(textarea()!.value).toBe('');
    go('dB');
    expect(textarea()!.value).toBe('B 초안');
  });

  it('for the list: the sent text is gone when the tab opens again', async () => {
    go('dN'); type('보낸 지시');
    sendButton()!.click(); flushSync();
    go(null);
    await answer(true);
    go('dN');
    expect(textarea()!.value).toBe('');
  });

  it('back before the answer: still being sent, then gone (not sent twice)', async () => {
    go('dT'); type('보낸 지시');
    sendButton()!.click(); flushSync();
    go('dY');
    go('dT');
    expect(sendButton()!.disabled).toBe(true);
    sendButton()!.click(); flushSync();
    expect(fetch).toHaveBeenCalledTimes(1);
    await answer(true);
    expect(textarea()!.value).toBe('');
    type('다음');
    expect(sendButton()!.disabled).toBe(false);
    go('dY'); go('dT');
    expect(textarea()!.value).toBe('다음');
    expect(sendButton()!.disabled).toBe(false);
  });

  it('back before a refusal: the text stays and can be sent again', async () => {
    go('dU'); type('거절될 지시');
    sendButton()!.click(); flushSync();
    go(null); go('dU');
    await answer(false);
    expect(textarea()!.value).toBe('거절될 지시');
    expect(sendButton()!.disabled).toBe(false);
  });

  it('a refused one is kept', async () => {
    go('dR'); type('거절될 지시');
    sendButton()!.click(); flushSync();
    go('dX');
    await answer(false);
    go('dR');
    expect(textarea()!.value).toBe('거절될 지시');
  });
});
