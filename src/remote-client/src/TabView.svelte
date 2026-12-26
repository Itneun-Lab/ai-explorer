<script module lang="ts">
  import type { ApiResult } from './api';

  /** Unsent instructions per tab, kept while the app is open (going back to the list loses nothing). */
  const drafts = new Map<string, string>();

  /** Instructions the PC has not answered yet, by tab: a view of the tab
   *  opened again meanwhile waits for the same answer. */
  const unanswered = new Map<string, { value: string; answer: Promise<ApiResult<null>> }>();

  export type ViewMode = 'text' | 'raw';
</script>

<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { Terminal } from '@xterm/xterm';
  import { keepAltScreenWithoutScrollback } from '../../shared/altScreenCapacity';
  import '@xterm/xterm/css/xterm.css';
  import * as api from './api';
  import { FontFitter } from './fitFont';
  import { reflow } from './reflow';
  import { ScreenFeed, type ScreenStatus } from './screen';
  import Badge from './Badge.svelte';
  import type { RemoteKey, RemoteTab } from './types';

  interface Props {
    tab: RemoteTab;
    /** W1 layout (list beside the tab): no back button. */
    wide: boolean;
    mode: ViewMode;
    onMode: (mode: ViewMode) => void;
    onBack: () => void;
    /** The screen socket said the tab ended / went to standby / was replaced. */
    onEnded: () => void;
  }

  let { tab, wide, mode, onMode, onBack, onEnded }: Props = $props();

  // An approval choice is typed in the box (one character, sent as that key
  // with no Enter); only the keys that cannot be typed there are buttons.
  const KEYS: { key: RemoteKey; label: string }[] = [
    { key: 'enter', label: 'Enter' },
    { key: 'esc', label: 'Esc' },
  ];
  const RENDER_MS = 200;
  const MAX_INSTRUCTION = 8000;
  /** .term-host padding (4+4) plus the room kept for the scrollbar (12). */
  const ROOM_X = 20;
  const ROOM_Y = 8;
  /** Re-measures after a font change (cell size is not exactly linear). */
  const FIT_PASSES = 3;

  let rawEl = $state<HTMLDivElement>();
  let rawHost = $state<HTMLDivElement>();
  let textEl = $state<HTMLDivElement>();
  let text = $state('');
  let status = $state<ScreenStatus>('connecting');
  let draft = $state(untrack(() => drafts.get(tab.id) ?? ''));
  let sending = $state(false);
  let keyBusy = $state(false);
  let notice = $state<string | null>(null);

  let term: Terminal | null = null;
  let feed: ScreenFeed | null = null;
  /** The 글 view follows new output unless the user scrolled up. */
  let atBottom = true;
  let renderTimer: ReturnType<typeof setTimeout> | null = null;
  let lastRender = 0;

  // One xterm per tab, the source of truth for both views. It is read-only:
  // stdin off, its helper textarea cannot raise the phone keyboard, and the
  // feed never sends anything (no input, no resize). Its size is whatever the
  // server says the PC terminal is.
  // Every tab-list push hands us a new `tab` object; only a different id may
  // rebuild the screen (a derived string stays equal, so the effect stays put).
  const tabId = $derived(tab.id);

  $effect(() => {
    const id = tabId;
    const host = rawHost;
    if (!host) return;
    return untrack(() => attach(id, host));
  });

  function attach(id: string, host: HTMLDivElement): () => void {
    const t = new Terminal({
      cols: 80,
      rows: 24,
      disableStdin: true,
      cursorBlink: false,
      scrollback: 3000,
      fontFamily: "Consolas, 'Cascadia Mono', D2Coding, Menlo, 'Roboto Mono', 'Noto Sans Mono', monospace",
      fontSize: 13,
      // A little more than the desktop's 1.0: Hangul rows run together at 1x otherwise.
      lineHeight: 1.1,
      theme: {
        background: '#1e1e1e', foreground: '#d4d4d4', cursor: '#d4d4d4', selectionBackground: '#264f78',
        black: '#1e1e1e', red: '#f44747', green: '#6a9955', yellow: '#d7ba7d', blue: '#569cd6',
        magenta: '#c586c0', cyan: '#4ec9b0', white: '#d4d4d4', brightBlack: '#808080', brightRed: '#f44747',
        brightGreen: '#6a9955', brightYellow: '#d7ba7d', brightBlue: '#569cd6', brightMagenta: '#c586c0',
        brightCyan: '#4ec9b0', brightWhite: '#ffffff',
      },
    });
    t.open(host);
    // Same as the desktop tab: a full-screen CLI replayed at a smaller size
    // keeps its rows in order (src/shared/altScreenCapacity.ts).
    keepAltScreenWithoutScrollback(t);
    const ta = t.textarea;
    if (ta) {
      ta.readOnly = true;
      ta.tabIndex = -1;
      ta.setAttribute('inputmode', 'none');
    }
    term = t;
    const f = new ScreenFeed({
      url: api.wsUrl(api.screenPath(id)),
      term: t,
      onStatus: (s) => { status = s; },
      onEnded: () => onEnded(),
      onWritten: scheduleRender,
      onResized: scheduleFit,
    });
    feed = f;
    f.start();
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') f.poke();
    };
    document.addEventListener('visibilitychange', onVisible);
    // The network is back: do not wait out the (longer) retry delay.
    const onOnline = (): void => { f.poke(); };
    window.addEventListener('online', onOnline);
    const ro = typeof ResizeObserver === 'function' && rawEl ? new ResizeObserver(() => scheduleFit()) : null;
    if (ro && rawEl) ro.observe(rawEl);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      ro?.disconnect();
      if (fitFrame) cancelAnimationFrame(fitFrame);
      fitFrame = 0;
      f.stop();
      if (renderTimer) clearTimeout(renderTimer);
      renderTimer = null;
      t.dispose();
      if (term === t) term = null;
      if (feed === f) feed = null;
    };
  }

  function renderText(toBottom = false): void {
    lastRender = Date.now();
    if (!term) return;
    const stick = toBottom || atBottom;
    text = reflow(term.buffer.active);
    if (stick) {
      void tick().then(() => {
        if (textEl) textEl.scrollTop = textEl.scrollHeight;
      });
    }
  }

  /** Throttled, trailing: the last write is always rendered. */
  function scheduleRender(): void {
    if (mode !== 'text' || renderTimer) return;
    const wait = Math.max(0, RENDER_MS - (Date.now() - lastRender));
    renderTimer = setTimeout(() => {
      renderTimer = null;
      renderText();
    }, wait);
  }

  let fitFrame = 0;
  const fitter = new FontFitter();

  /** Next frame: the 원본 view's font fits the room (see fitFont). */
  function scheduleFit(): void {
    if (fitFrame || typeof requestAnimationFrame !== 'function') return;
    fitFrame = requestAnimationFrame(() => {
      fitFrame = 0;
      fitPass(0);
    });
  }

  function fitPass(pass: number): void {
    const t = term;
    const room = rawEl;
    // Offscreen (글 view) the box has no width of its own to fit.
    if (!t || !room || !rawHost || mode !== 'raw' || !t.options) return;
    const screen = rawHost.querySelector<HTMLElement>('.xterm-screen');
    if (!screen) return;
    const cur = t.options.fontSize ?? 13;
    const key = `${room.offsetWidth}x${room.offsetHeight}:${t.cols}x${t.rows}`;
    const next = fitter.next(cur, screen.offsetWidth, screen.offsetHeight, room.clientWidth - ROOM_X, room.clientHeight - ROOM_Y, key);
    if (next === cur) return;
    t.options.fontSize = next;
    if (pass + 1 < FIT_PASSES) {
      fitFrame = requestAnimationFrame(() => {
        fitFrame = 0;
        fitPass(pass + 1);
      });
    }
  }

  $effect(() => {
    if (mode === 'text') {
      untrack(() => {
        atBottom = true;
        renderText(true);
      });
    } else {
      untrack(() => {
        scheduleFit();
        term?.scrollToBottom();
      });
    }
  });

  function onTextScroll(): void {
    const el = textEl;
    if (!el) return;
    atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
  }

  function onDraftInput(): void {
    drafts.set(tab.id, draft);
  }

  async function send(): Promise<void> {
    const value = draft;
    if (!value.trim() || sending || !tab.canInstruct) return;
    // `tab` is the parent's tab on screen: after the answer it may be another
    // one, or none (this view is then gone).
    const id = tab.id;
    const sent = { value, answer: api.instruct(id, value) };
    unanswered.set(id, sent);
    await answered(id, sent);
  }

  async function answered(id: string, { value, answer }: { value: string; answer: Promise<ApiResult<null>> }): Promise<void> {
    sending = true;
    notice = null;
    const r = await answer;
    unanswered.delete(id);
    sending = false;
    if (r.ok) {
      if (draft === value) draft = '';
      if (drafts.get(id) === value) drafts.delete(id);
    } else {
      notice = r.reason;
    }
  }

  untrack(() => {
    const sent = unanswered.get(tab.id);
    if (sent) void answered(tab.id, sent);
  });

  const keyOn = (key: RemoteKey): boolean => (key === 'esc' ? tab.canEsc : tab.canKeys);

  async function pressKey(key: RemoteKey): Promise<void> {
    if (keyBusy || !keyOn(key)) return;
    keyBusy = true;
    notice = null;
    const r = await api.sendKey(tab.id, key);
    keyBusy = false;
    if (!r.ok) notice = r.reason;
  }

  const statusLine = $derived(
    status === 'connecting' ? '화면을 불러오는 중…'
      : status === 'dropped' ? '연결 끊김 · 다시 연결 중'
        : status === 'ended' ? '이 탭의 화면을 더 받을 수 없습니다'
          : null,
  );
</script>

<div class="tabview">
  <header class="top">
    {#if !wide}
      <button class="back" type="button" onclick={onBack} aria-label="목록으로">‹</button>
    {/if}
    <div class="title">
      <span class="name">{tab.name}</span>
      <span class="tool">{tab.tool}</span>
    </div>
    <Badge state={tab.state} />
    <button
      class="mode"
      type="button"
      onclick={() => onMode(mode === 'text' ? 'raw' : 'text')}
      title={mode === 'text' ? 'PC 화면 그대로 보기(가로로 밀어 보기)' : '휴대폰 폭에 맞춘 글로 보기'}
    >{mode === 'text' ? '원본' : '글'}</button>
  </header>

  <div class="screen">
    <div class="raw" class:offscreen={mode !== 'raw'} aria-hidden={mode !== 'raw'} bind:this={rawEl}>
      <div class="term-host" bind:this={rawHost}></div>
    </div>
    {#if mode === 'text'}
      <div class="text" bind:this={textEl} onscroll={onTextScroll}>{text}</div>
    {/if}
  </div>

  {#if statusLine}
    <p class="status" role="status">{statusLine}</p>
  {/if}

  <div class="controls">
    {#if tab.state === 'input'}
      <p class="hint">고를 번호를 입력해 보내세요 (Enter는 따로)</p>
    {:else if tab.state === 'working' && tab.canEsc}
      <p class="hint">Esc로 작업을 멈출 수 있습니다</p>
    {/if}
    <div class="keys">
      {#each KEYS as k (k.key)}
        <button
          type="button"
          class="key"
          disabled={!keyOn(k.key) || keyBusy}
          onclick={() => pressKey(k.key)}
        >{k.label}</button>
      {/each}
    </div>

    {#if tab.ai}
      <!-- Always there, so the next instruction can be written while the tab
           works; only 보내기 waits until the tab can take it. -->
      <div class="instruct">
        <textarea
          bind:value={draft}
          oninput={onDraftInput}
          rows="2"
          maxlength={MAX_INSTRUCTION}
          placeholder={tab.state === 'input' ? '번호 (한 글자)' : '지시할 내용'}
          readonly={sending}
          aria-label="지시할 내용"
        ></textarea>
        <button type="button" class="send" disabled={sending || !draft.trim() || !tab.canInstruct} onclick={send}>
          {sending ? '보내는 중…' : '보내기'}
        </button>
      </div>
    {/if}
    {#if !tab.canInstruct}
      <p class="reason">{tab.reason ?? '지금은 이 탭에 지시할 수 없습니다'}</p>
    {/if}

    {#if notice}
      <p class="notice" role="alert">{notice}</p>
    {/if}
  </div>
</div>

<style>
  .tabview {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    min-width: 0;
  }

  .top {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--line);
    background: var(--panel);
    min-height: 48px;
  }
  .back {
    font-size: 26px;
    line-height: 1;
    padding: 2px 12px 6px;
    background: transparent;
    border: 0;
    color: var(--text);
  }
  .title {
    display: flex;
    align-items: baseline;
    gap: 6px;
    min-width: 0;
    flex: 1;
  }
  .name {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tool {
    color: var(--muted);
    font-size: 12px;
    flex-shrink: 0;
  }
  .mode {
    flex-shrink: 0;
    padding: 6px 12px;
  }

  .screen {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: #1e1e1e;
  }
  .raw {
    flex: 1;
    min-height: 0;
    overflow: auto;
    -webkit-overflow-scrolling: touch;
  }
  /* Hidden but laid out, so xterm keeps measuring cells correctly. */
  .raw.offscreen {
    position: absolute;
    left: -100000px;
    top: 0;
    visibility: hidden;
    pointer-events: none;
  }
  .term-host {
    width: max-content;
    padding: 4px;
  }
  /* Room for the scrollbar beside the last column (cols are fixed, not fitted). */
  .term-host :global(.xterm) {
    padding-right: 12px;
  }
  .text {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 8px 10px;
    margin: 0;
    font-family: Consolas, 'Cascadia Mono', D2Coding, Menlo, 'Roboto Mono', 'Noto Sans Mono', monospace;
    font-size: 13px;
    line-height: 1.45;
    color: #d4d4d4;
    white-space: pre-wrap;
    word-break: break-word;
    overflow-wrap: anywhere;
  }

  .status {
    margin: 0;
    padding: 4px 10px;
    font-size: 13px;
    color: var(--warn);
    background: var(--panel);
    border-top: 1px solid var(--line);
  }

  .controls {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px 10px;
    border-top: 1px solid var(--line);
    background: var(--panel);
  }
  .hint {
    margin: 0;
    color: var(--input);
    font-weight: 600;
  }
  .keys {
    display: flex;
    gap: 6px;
  }
  .key {
    flex: 1;
    min-height: 40px;
    font-family: Consolas, Menlo, monospace;
  }
  .instruct {
    display: flex;
    gap: 6px;
    align-items: stretch;
  }
  textarea {
    flex: 1;
    min-width: 0;
    resize: vertical;
    min-height: 44px;
    max-height: 40vh;
    font: inherit;
    font-size: 16px;
    padding: 8px;
    border-radius: 6px;
    border: 1px solid var(--line-strong);
    background: var(--field);
    color: var(--text);
  }
  .send {
    flex-shrink: 0;
    min-width: 72px;
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
    font-weight: 600;
  }
  .reason {
    margin: 0;
    color: var(--muted);
  }
  .notice {
    margin: 0;
    color: var(--error);
  }
</style>
