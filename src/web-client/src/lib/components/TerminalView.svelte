<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { TerminalInstance } from '../terminal/TerminalInstance';
  import { announceRendererChange } from '../terminal/instanceRegistry';
  import { wsStore } from '../stores/wsStore.svelte';
  import { settingsStore } from '../stores/settingsStore.svelte';
  import { sessionsStore } from '../stores/sessionsStore.svelte';
  import { typingElsewhere } from '../terminal/keyboard';
  import { DEFAULT_TERMINAL_SCROLLBACK } from '../constants';

  let { sid, takesKeyboard = () => false }: {
    sid: string;
    /** Asked as the terminal is made: is this the tab the user is on? Later
     *  changes are the parent's focus effect's; that may have run before
     *  this terminal existed, so it can't cover the start. */
    takesKeyboard?: () => boolean;
  } = $props();

  let containerEl: HTMLDivElement;
  let inst: TerminalInstance | null = null;
  // True until the server's replay-end signal arrives (or the watchdog
  // fires inside TerminalInstance). Drives the "불러오는 중…" overlay so the
  // user gets feedback instead of staring at a black pane during the initial
  // attach replay for big sessions.
  let loading = $state(true);

  // The terminal stopped drawing (see WriteQueueHost.onStalled). Made anew
  // once; if it stops again soon, whatever breaks it is in the log and would
  // break every new one: say so and leave it to the user.
  const REBUILD_AGAIN_MS = 10 * 60_000;
  let broken = $state(false);
  let rebuiltAt: number | null = null;

  function onStalled(): void {
    const again = rebuiltAt !== null && Date.now() - rebuiltAt < REBUILD_AGAIN_MS;
    console.error(`[terminal ${sid.slice(-8)}] stopped drawing; ${again ? 'again after a rebuild, giving up' : 'rebuilding it from the log'}`);
    if (again) { broken = true; loading = false; return; }
    rebuild();
  }

  function rebuild(): void {
    rebuiltAt = Date.now();
    broken = false;
    // Its input box goes with the old terminal: the new one takes the
    // keyboard only if that is where it was.
    const typing = containerEl.contains(document.activeElement);
    teardown();
    setup();
    if (typing) inst?.focus();
    announceRendererChange(sid); // same as a renderer change: fit it again
  }

  function teardown(): void {
    if (inst) { inst.dispose(); inst = null; }
  }

  function setup(): void {
    if (!containerEl) return;
    const scrollback = DEFAULT_TERMINAL_SCROLLBACK;
    // Snapshot cursorBlink at mount: re-applying mid-life would force a
    // teardown of the live terminal, too disruptive for a cosmetic preference
    // change. New tabs / re-mounts pick up the latest value automatically.
    const cursorBlink = untrack(() => settingsStore.cursorBlink);
    // Appearance (line height / family) follows the same snapshot-at-mount
    // lifecycle; font size is always the default. Empty fontFamily means "use default".
    const appearance = untrack(() => ({
      lineHeight: settingsStore.terminalLineHeight,
      fontFamily: settingsStore.terminalFontFamily,
    }));
    loading = true;
    // codex는 히스토리 트림 시 ESC[3J로 스크롤백을 통째로 지운다 — 스트립해서
    // 로컬 스크롤백을 보존한다 (자세한 사유는 TerminalInstance.strip3J 참고).
    const tool = untrack(() => sessionsStore.sessions.find((s) => s.id === sid)?.tool);
    inst = new TerminalInstance(
      containerEl, wsStore.client(), sid, scrollback, cursorBlink, appearance,
      () => { loading = false; },
      tool === 'codex',
      tool === 'codex',
      tool !== 'claude',
    );
    inst.onStalled = onStalled;
  }

  // ─── Scrollback search (Ctrl+F) ─────────────────────────────────────────
  let searchOpen = $state(false);
  let searchQuery = $state('');
  let searchInputEl: HTMLInputElement | undefined = $state(undefined);

  // Capture phase so Ctrl+F is intercepted BEFORE ProxyInput's keydown maps
  // it to the ^F control char and ships it to the CLI.
  function onWrapKeydownCapture(e: KeyboardEvent): void {
    if (e.ctrlKey && !e.altKey && !e.metaKey && (e.code === 'KeyF' || e.key.toLowerCase() === 'f')) {
      e.preventDefault();
      e.stopPropagation();
      searchOpen = true;
      queueMicrotask(() => { searchInputEl?.focus(); searchInputEl?.select(); });
    }
  }

  function closeSearch(): void {
    searchOpen = false;
    searchQuery = '';
    inst?.clearSearch();
    inst?.focus();
  }

  function onSearchKeydown(e: KeyboardEvent): void {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) inst?.findPrevious(searchQuery);
      else inst?.findNext(searchQuery);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeSearch();
    }
  }

  $effect(() => {
    void sid;
    broken = false;
    rebuiltAt = null;
    teardown();
    setup();
    // untrack: a change of focus must not make the terminal anew.
    if (untrack(() => takesKeyboard()) && !typingElsewhere()) inst?.focus();
    return teardown;
  });

  onDestroy(teardown);
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="terminal-wrap" data-term-sid={sid} onkeydowncapture={onWrapKeydownCapture}>
  <div bind:this={containerEl} class="terminal-container"></div>
  {#if searchOpen}
    <div class="search-bar">
      <input
        bind:this={searchInputEl}
        bind:value={searchQuery}
        placeholder="검색…"
        spellcheck="false"
        oninput={() => inst?.findNext(searchQuery, true)}
        onkeydown={onSearchKeydown}
      />
      <button title="이전 (Shift+Enter)" aria-label="이전 결과" onclick={() => inst?.findPrevious(searchQuery)}>↑</button>
      <button title="다음 (Enter)" aria-label="다음 결과" onclick={() => inst?.findNext(searchQuery)}>↓</button>
      <button title="닫기 (Esc)" aria-label="검색 닫기" onclick={closeSearch}>×</button>
    </div>
  {/if}
  {#if broken}
    <div class="broken-bar" role="alert">
      <span>이 탭의 화면을 더 그리지 못하고 있습니다. 탭에서 실행 중인 작업은 계속됩니다.</span>
      <button onclick={rebuild}>다시 그리기</button>
    </div>
  {/if}
  {#if loading}
    <div class="loading-overlay" aria-live="polite">
      <span class="spinner"></span>
      <span class="msg">불러오는 중…</span>
    </div>
  {/if}
</div>

<style>
  .terminal-wrap {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .terminal-container {
    flex: 1;
    min-height: 0;
    background: #1e1e1e;
    /* Pane.svelte's ResizeObserver pushes our exact cols/rows to the PTY
       (FitAddon-measured), so xterm fits the container without needing a
       fallback horizontal scrollbar — but keep overflow:auto as a defensive
       safety net in case a brief mid-resize layout makes xterm momentarily
       wider than the container. */
    overflow: auto;
  }

  /* Ctrl+F search bar — floats over the terminal's top-right corner, above
     the loading overlay (z-index 40). */
  .search-bar {
    position: absolute;
    top: 6px; right: 14px;
    z-index: 45;
    display: flex; align-items: center; gap: 2px;
    background: #252526;
    border: 1px solid #454545;
    border-radius: 4px;
    padding: 3px 4px;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
  }
  .search-bar input {
    width: 170px;
    background: #3c3c3c; border: 1px solid transparent; color: #d4d4d4;
    font-size: 0.8rem; padding: 3px 7px; border-radius: 2px;
    font-family: 'Cascadia Code', Consolas, monospace;
  }
  .search-bar input:focus { outline: none; border-color: #4080ff; }
  .search-bar button {
    background: transparent; border: 0; color: #aaa; cursor: pointer;
    padding: 2px 6px; border-radius: 3px; font-size: 0.85rem; line-height: 1.2;
  }
  .search-bar button:hover { background: #37373d; color: #fff; }

  .broken-bar {
    position: absolute;
    inset: auto 0 0 0;
    z-index: 45;
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 6px 12px;
    background: #5a1d1d; color: #f0d0d0;
    font-size: 0.8rem;
  }
  .broken-bar button {
    background: #37373d; border: 1px solid #6a6a6a; color: #fff; cursor: pointer;
    padding: 3px 10px; border-radius: 3px; font-size: 0.8rem; white-space: nowrap;
  }

  .loading-overlay {
    position: absolute;
    inset: 0;
    background: #1e1e1e;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    z-index: 40;
    pointer-events: none;
    color: #aaa;
    font-size: 0.82rem;
    letter-spacing: 0.2px;
    /* Brief fade so the transition from "loading" to "ready" isn't a hard
       cut — the content underneath has just been parsed and is about to
       paint, so a 180ms cross-fade lands the eye on the new content. */
    animation: overlay-fade-in 120ms ease-out;
  }
  @keyframes overlay-fade-in {
    from { opacity: 0; }
    to   { opacity: 1; }
  }
  .loading-overlay .spinner {
    width: 14px;
    height: 14px;
    border: 2px solid #333;
    border-top-color: #888;
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* xterm 6 draws its own scrollbar (an overlay inside .xterm-scrollable-element:
     shown while the pointer is over the terminal or the view scrolls, faded out
     otherwise). The old ::-webkit-scrollbar rules on .xterm-viewport no longer
     reach anything visible — that element is an empty placeholder now. The slider
     colors come from the xterm theme (TerminalInstance); its width is xterm's own
     (14px), which FitAddon subtracts when it counts columns. */

  /* xterm 6 moves its helper textarea (inline top/left) to the cursor cell and only
     when the cursor moves. After the grid shrinks, that textarea can sit below the
     new bottom edge; .terminal-container is overflow:auto, so a native scrollbar
     appeared beside xterm's own and took a column's width. Clip at the xterm
     element so nothing positioned inside it adds to the container's scroll area. */
  .terminal-container :global(.xterm) {
    overflow: clip;
  }

  /* Alternate screen (claude/codex TUI): no local scrollback, the CLI scrolls
     itself — no scrollbar (class set by TerminalInstance). xterm already hides it
     when there is nothing to scroll; this keeps it hidden regardless. */
  .terminal-container:global(.alt-screen) :global(.xterm-scrollable-element > .scrollbar) {
    display: none;
  }
</style>
