<script lang="ts">
  import { onDestroy } from 'svelte';
  import TabBar from './TabBar.svelte';
  import TerminalView from './TerminalView.svelte';
  import ClosedScreen from './ClosedScreen.svelte';
  import { isClosed, type SessionRow } from '../api/types';
  import { layoutStore, type PaneId } from '../stores/layoutStore.svelte';
  import { sessionsStore } from '../stores/sessionsStore.svelte';
  import { settingsStore } from '../stores/settingsStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { HttpClient } from '../api/httpClient';
  import { paneCellDimensions, takesRoom } from '../terminal/measure';
  import { getInstance, onRendererChange, resizePending, sentResize, type SentResize } from '../terminal/instanceRegistry';
  import { typingElsewhere } from '../terminal/keyboard';
  import { flog } from '../diag/focusLog';

  let { paneId }: { paneId: PaneId } = $props();
  const activeSid = $derived(layoutStore.getActive(paneId));
  const isFocused = $derived(layoutStore.focusedPaneId === paneId);
  // Single layout: nothing to tell apart, so skip the focus frame.
  const showFocusFrame = $derived(isFocused && layoutStore.mode !== 'single');
  const paneSessions = $derived(sessionsStore.sessions.filter((s) => s.paneId === paneId));
  // Pre-filter to running sessions for the slot render below. Doing this in
  // $derived rather than via a nested {#if} inside the {#each} matters: Svelte's
  // keyed-each preserves outer iteration blocks by key, but an inner {#if}
  // dependent on s.status (re-read from a fresh object after every refresh)
  // can tear down and remount the slot DOM on every refresh — that was the
  // "tab add/close redraws every terminal from the top" symptom. With the
  // filter hoisted, every slot in the each block is unconditionally rendered
  // and Svelte preserves them by id across array reassignments.
  const runningSessions = $derived(paneSessions.filter((s) => s.status === 'running'));
  // The active tab is closed (유휴 탭 자동 종료 while it was shown, or moved to
  // with Ctrl+Tab): its last screen until the first key or the button.
  const closedActive = $derived(paneSessions.find((s) => s.id === activeSid && isClosed(s)) ?? null);
  let reopening = $state(false);
  async function reopenClosed(s: SessionRow): Promise<void> {
    if (reopening) return;
    reopening = true;
    try {
      const newId = await sessionsStore.acceptRestore(s.id, paneCellDimensions(paneEl), { yoloMode: settingsStore.yoloMode });
      // Only if the user is still on it (they may have switched tabs while
      // it opened): the reopened tab then just waits in the tab bar.
      if (layoutStore.getActive(paneId) === s.id) layoutStore.setActive(paneId, newId);
    } catch (err) {
      toastStore.show(`'${s.tabLabel ?? s.tool}' 다시 열기 실패: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      reopening = false;
    }
  }
  let dragHover = $state(false);
  let paneEl: HTMLElement | undefined = $state(undefined);
  let tabBar: TabBar | undefined = $state(undefined);
  // Same rule as TabBar: free 모드 panes have no CLI of their own.
  const paneTool = $derived(settingsStore.paneMode === 'free' ? null : settingsStore.toolForPane(paneId));

  function openNewTabMenu(e: MouseEvent): void {
    // The menu closes on any window click — don't let this one reach it.
    e.stopPropagation();
    tabBar?.openMenuBelow((e.currentTarget as HTMLElement).getBoundingClientRect());
  }

  // ─── PTY resize on container size change ──────────────────────────────
  // Without this, the PTY stays at its spawn-time cols/rows forever. Opening
  // the bottom usage dock or switching layout modes shrinks the pane but the
  // PTY keeps emitting at the old width — TUI box borders end up clipped by
  // the outer `overflow: auto` in TerminalView, and Korean TUI apps look
  // visually broken on the right edge.
  //
  // We debounce because flex/grid transitions and drag-resize fire dozens of
  // ResizeObserver entries per second; only the settled size matters. The
  // xterm grid is resized locally right away (single viewer) and the PTY is
  // told afterwards; the daemon's echo just confirms the PTY size.
  const httpClient = new HttpClient();
  let lastSent: SentResize | null = null;
  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  let resizeObserver: ResizeObserver | null = null;
  // ─── "Applying resize" overlay ────────────────────────────────────────
  // When we push a new cols/rows to the PTY, the running TUI (claude/codex)
  // gets SIGWINCH and responds with a clear-screen + full redraw. To the
  // user that looks like the terminal "reloading itself" in front of them.
  // Cover the terminal area with a brief overlay during the redraw so the
  // intermediate state is hidden; the cover lifts ~RESIZE_COVER_MS after the
  // resize is sent, by which time the CLI has finished its redraw.
  const RESIZE_COVER_MS = 500;
  let resizing = $state(false);
  let resizingHideTimer: ReturnType<typeof setTimeout> | null = null;
  // One follow-up measurement after each resize we send. The container can
  // keep settling after the ResizeObserver burst (maximize/restore animation,
  // display or RDP resolution change, xterm re-measuring its cell size), and
  // a stale final measurement would otherwise leave the terminal mis-fitted
  // until the next unrelated resize. flushResize dedups, so this is a no-op
  // when nothing changed.
  const RESIZE_VERIFY_MS = 600;
  let resizeVerifyTimer: ReturnType<typeof setTimeout> | null = null;

  function scheduleResize(opts: { showOverlay?: boolean } = {}): void {
    if (resizeTimer !== null) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(flushResize, 150);
    // Show the overlay AT THE MOMENT the container size changes (not after
    // the debounce). Otherwise the 150ms debounce window shows the old
    // terminal at the new container size — that gap is exactly the visual
    // we're trying to hide. Skip on the very first resize for a pane (still
    // null lastSent) so freshly opened tabs don't flash the overlay.
    if (opts.showOverlay && lastSent !== null && !closedActive) {
      resizing = true;
      if (resizingHideTimer !== null) {
        clearTimeout(resizingHideTimer);
        resizingHideTimer = null;
      }
    }
  }

  function flushResize(): void {
    resizeTimer = null;
    const sid = activeSid;
    // A closed tab on display has no terminal to fit: nothing to resize. A pane
    // behind a maximized one (display:none) keeps its PTY's size until shown.
    if (!sid || !paneEl || closedActive?.id === sid || !takesRoom(paneEl)) {
      if (resizing) resizing = false;
      return;
    }
    // Prefer the live xterm's actual cell measurement (via FitAddon) over
    // the static CELL_W/CELL_H estimate. With the static estimate, the
    // ~6% over-shoot on cell height accumulates into 2–3 rows of dead space
    // at the bottom of each terminal, and the resulting cols/rows mismatch
    // makes the outer `overflow: auto` re-evaluate the scrollbar on every
    // write — visible as heavy flicker in high-output panes (codex, claude).
    const inst = getInstance(sid);
    const measured = inst?.proposeDimensions();
    const { cols, rows } = measured ?? paneCellDimensions(paneEl);
    // A collapsed or hidden pane (display change mid-flight, maximized
    // sibling) measures as a sliver. Never push that to the PTY — the TUI
    // would redraw for 2 columns and leave the damage in scrollback.
    if (cols < 10 || rows < 3) {
      if (resizing) resizing = false;
      return;
    }

    // Single viewer: the screen follows the pane immediately; the PTY is told
    // afterwards. Applying locally first is what keeps the grid fitted while
    // a resize is in flight (and if the daemon's echo is slow or lost).
    inst?.resizeLocal(cols, rows);

    // Skip if the PTY (as last confirmed by the daemon) is already at this
    // size. Critical when the user just clicked + or switched tabs: activeSid
    // changes but the pane container is the same, so the new tab's PTY —
    // already spawned at this cols/rows — doesn't need another resize. Without
    // this check we sent a redundant resize, the just-launched TUI got
    // SIGWINCH, did its clear-screen + redraw, and the tab "loaded twice".
    const current = inst?.currentDimensions();
    if (current && current.cols === cols && current.rows === rows) {
      if (resizing) resizing = false;
      return;
    }
    if (resizePending(lastSent, sid, cols, rows)) {
      // Already requested; the daemon's echo hasn't landed yet.
      if (resizing) resizing = false;
      return;
    }
    lastSent = sentResize(sid, cols, rows);
    void httpClient.resize(sid, cols, rows).catch(() => {
      // Resize is fire-and-forget — a failed call (session just exited, brief
      // network blip) means the PTY stays at its previous size. Next settled
      // resize will retry automatically. No toast: noisy during teardown.
      lastSent = null;
      if (resizingHideTimer !== null) {
        clearTimeout(resizingHideTimer);
        resizingHideTimer = null;
      }
      if (resizing) resizing = false;
    });
    // Schedule the post-resize cleanup: lift any overlay AND snap the
    // viewport to the bottom of the xterm buffer. xterm does NOT auto-scroll
    // on writes when the user is reading scrollback, so a resized TUI's
    // redraw lands at the bottom of the buffer but the user still sees the
    // pre-resize history above — looks like "scroll didn't follow". We
    // unconditionally pull the viewport down once the redraw has had time
    // to settle. For panes already at the bottom (auto-follow), this is a
    // no-op; for panes scrolled up, it now matches the just-applied state.
    if (resizingHideTimer !== null) clearTimeout(resizingHideTimer);
    resizingHideTimer = setTimeout(() => {
      resizing = false;
      resizingHideTimer = null;
      getInstance(sid)?.scrollToBottom();
    }, RESIZE_COVER_MS);
    if (resizeVerifyTimer !== null) clearTimeout(resizeVerifyTimer);
    resizeVerifyTimer = setTimeout(() => {
      resizeVerifyTimer = null;
      scheduleResize();
    }, RESIZE_VERIFY_MS);
  }

  $effect(() => {
    if (!paneEl) return;
    // Only the ResizeObserver path raises the overlay — that's a genuine
    // container-size change requiring a TUI redraw. The activeSid path below
    // is a tab switch where the PTY size usually doesn't actually change.
    resizeObserver = new ResizeObserver(() => scheduleResize({ showOverlay: true }));
    resizeObserver.observe(paneEl);

    // Display scale (DPI) changes — dragging the window to a monitor with a
    // different Windows scale, or changing the scale setting — keep the
    // pane's CSS size identical, so ResizeObserver never fires. xterm does
    // re-measure its cell size on its own, which silently changes how many
    // cols/rows fit; without a re-measure here the PTY keeps the old grid and
    // the content no longer fits the pane. A `resolution` media query only
    // matches the current ratio, so re-arm it after every change.
    let dprQuery: MediaQueryList | null = null;
    const onDprChange = (): void => {
      armDprWatch();
      scheduleResize({ showOverlay: true });
    };
    function armDprWatch(): void {
      dprQuery?.removeEventListener('change', onDprChange);
      dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      dprQuery.addEventListener('change', onDprChange);
    }
    armDprWatch();

    // A terminal falling back from WebGL to the DOM renderer changes its cell
    // size without any container resize; re-measure when it is this pane's tab.
    const offRenderer = onRendererChange((sid) => { if (sid === activeSid) scheduleResize(); });

    // Web fonts finishing their load also change xterm's cell metrics
    // without any container resize.
    let alive = true;
    void document.fonts?.ready.then(() => { if (alive) scheduleResize(); });

    return () => {
      alive = false;
      offRenderer();
      resizeObserver?.disconnect();
      resizeObserver = null;
      dprQuery?.removeEventListener('change', onDprChange);
      dprQuery = null;
    };
  });

  // Newly-activated tabs need an immediate resize push — the PTY was spawned
  // against whatever the container looked like at spawn time, but the user
  // may have changed the layout since (or the spawn used a hardcoded 80×24
  // fallback, see KeyboardShortcuts).
  $effect(() => {
    void activeSid;
    scheduleResize();
  });

  onDestroy(() => {
    if (resizeTimer !== null) clearTimeout(resizeTimer);
    if (resizingHideTimer !== null) clearTimeout(resizingHideTimer);
    if (resizeVerifyTimer !== null) clearTimeout(resizeVerifyTimer);
  });

  // Eagerly mount every running session in this pane. The previous "lazy on
  // first activation" approach saved memory but had a much worse symptom:
  // closing the active tab fell back to a sibling that had never been
  // mounted, paying the full attach + fromSeq=1 server replay at exactly
  // the moment the user wanted to keep working. With eager mount, tab
  // switches are pure display:flex/none toggles — instant, no replay, and
  // the resize observer below can also keep their PTY sizes in sync.
  //
  // Orphaned sessions stay unmounted: they have no live PTY and their tabs
  // serve only as a "click to restore" prompt; eager-attaching to each one
  // would replay history for sessions the user might never resurrect.

  // When this pane becomes the focused one (via Alt+N or click), move browser
  // focus into its terminal so the user can start typing.
  //
  // MUST go through TerminalInstance.focus() (→ the hidden proxy textarea),
  // NOT the xterm-helper-textarea directly. This app isolates Korean IME
  // composition in the proxy; focusing the helper instead blurs the proxy and
  // triggers a focus ping-pong (helper → proxy → helper …). Svelte re-runs
  // this $effect whenever its reactive deps change — including refreshes from
  // OTHER panes' CLI activity — and a re-run landing mid-composition blurred
  // the proxy, breaking the 조합 with an IME "딩동" and dropped input.
  // TerminalInstance.focus() is idempotent (re-focusing the already-focused
  // proxy fires no blur), so re-runs are now harmless.
  // preventScroll (inside ProxyInput.focus) keeps a scrolled-up viewport put.
  $effect(() => {
    if (!activeSid || !hasKeyboard()) return;
    flog('pane-refocus', { pane: paneId, sid: activeSid.slice(-6) });
    getInstance(activeSid)?.focus();
  });

  /** The terminal this pane shows takes the keyboard: this is the focused
   *  pane, or none was clicked yet (the app just started) and no text field
   *  or other pane's terminal has it. */
  function hasKeyboard(): boolean {
    if (layoutStore.focusedPaneId !== null) return isFocused;
    const other = document.activeElement?.closest('.terminal-container')?.closest<HTMLElement>('.pane');
    return !typingElsewhere() && (!other || other.dataset.paneId === paneId);
  }

  function onPaneMouseDown(): void {
    layoutStore.setFocused(paneId);
  }

  function onDragOver(ev: DragEvent): void {
    // Accept only our own tab drags. The dragged sid is set on dataTransfer
    // in TabBar.onDragStart; getData inside dragover returns "" in most
    // browsers for security reasons, so we accept any drag and validate on drop.
    ev.preventDefault();
    ev.dataTransfer!.dropEffect = 'move';
    dragHover = true;
  }
  function onDragLeave(_ev: DragEvent): void { dragHover = false; }

  async function onDrop(ev: DragEvent): Promise<void> {
    ev.preventDefault();
    dragHover = false;
    const sid = ev.dataTransfer?.getData('text/plain');
    if (!sid) return;
    const s = sessionsStore.sessions.find((x) => x.id === sid);
    if (!s || s.paneId === paneId) return;
    const sourcePaneId = s.paneId as PaneId | null;
    try {
      await sessionsStore.movePane(sid, paneId);
    } catch (err) {
      toastStore.show(`탭 이동 실패: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    // Clear source pane's active if it was the moved tab so we don't render
    // TerminalView twice for the same sid.
    if (sourcePaneId && layoutStore.getActive(sourcePaneId) === sid) {
      // The last tab as the bar shows it (the list itself is in another order).
      const fallback = sessionsStore.tabsInPane(sourcePaneId)
        .filter((x) => x.id !== sid)
        .at(-1)?.id ?? null;
      layoutStore.setActive(sourcePaneId, fallback);
    }
    layoutStore.show(paneId, sid);
  }
</script>

<section
  class="pane"
  class:drag-hover={dragHover}
  class:focused={isFocused}
  class:focus-frame={showFocusFrame}
  bind:this={paneEl}
  data-pane-id={paneId}
  onmousedown={onPaneMouseDown}
  ondragover={onDragOver}
  ondragleave={onDragLeave}
  ondrop={onDrop}
  role="region"
>
  <TabBar {paneId} bind:this={tabBar} />
  <div class="terminal-stack">
    {#each runningSessions as s (s.id)}
      <div
        class="terminal-slot"
        class:active={s.id === activeSid}
        data-sid={s.id}
      >
        <TerminalView sid={s.id} takesKeyboard={() => s.id === activeSid && hasKeyboard()} />
      </div>
    {/each}
    {#if closedActive}
      {#each [closedActive] as s (s.id)}
        <ClosedScreen session={s} show={true} measure={() => paneCellDimensions(paneEl)} busy={reopening}
                      keyed={isFocused} onreopen={() => void reopenClosed(s)} />
      {/each}
    {/if}
    {#if activeSid === null}
      <div class="placeholder">
        <div class="ph">
          <p class="ph-title">{paneSessions.length > 0 ? '위에서 탭을 고르거나 새 탭을 여세요.' : '이 영역에 열린 탭이 없습니다.'}</p>
          <div class="ph-actions">
            {#if paneTool}
              <button class="ph-primary" onclick={(e) => { e.stopPropagation(); tabBar?.openExistingFolder(); }}>📁 기존 폴더 열기…</button>
              <button onclick={openNewTabMenu}>＋ 새 탭 메뉴</button>
            {:else}
              <button class="ph-primary" onclick={openNewTabMenu}>＋ 새 탭 열기</button>
            {/if}
          </div>
          <p class="ph-hint">
            이미 작업 중인 프로젝트 폴더를 열면 터미널에서 <code>cd 폴더</code> 후 CLI를 실행한 것과 같습니다.
            새 탭 메뉴에서는 새 프로젝트 만들기와 최근에 연 폴더도 고를 수 있습니다.
          </p>
          <p class="ph-hint">
            터미널에서 <code>aie claude</code>처럼 실행하면 현재 폴더가 이 앱의 탭으로 열립니다. 탐색기에서 폴더를
            우클릭해 AI Explorer 메뉴로 열 수도 있습니다(Windows 11은 '더 많은 옵션 표시' 안에 있을 수 있음).
          </p>
        </div>
      </div>
    {/if}
    {#if resizing}
      <div class="resize-overlay" aria-hidden="true">
        <span class="spinner"></span>
        <span class="msg">크기 적용 중…</span>
      </div>
    {/if}
  </div>
</section>

<style>
  .pane {
    display: flex; flex-direction: column; min-height: 0; min-width: 0;
    height: 100%; border: 1px solid #2c2c2c;
    position: relative;
    transition: border-color 0.15s ease;
  }
  /* Focused pane: tab strip background lifts (matches Electron)… */
  .pane.focused { border-color: #555; }
  .pane.focused :global(.tab-row) { background: #2d2d2d; }
  /* …and in split layouts an accent frame is drawn OVER the pane. An overlay
     (not a thicker border) so the terminal's measured size never changes —
     a border width change would trigger a PTY resize + TUI redraw on every
     focus switch. pointer-events: none keeps clicks reaching the terminal. */
  .pane::after {
    content: ''; position: absolute; inset: -1px; z-index: 30;
    pointer-events: none; border: 2px solid transparent; border-radius: 2px;
    transition: border-color 0.12s ease;
  }
  .pane.focus-frame::after { border-color: rgba(64, 128, 255, 0.55); }
  .pane.focus-frame :global(.tab-row) { background: #262b35; }
  .pane.drag-hover { box-shadow: inset 0 0 0 2px #4080ff; }
  .pane.drag-hover::after { border-color: #4080ff; }
  /* Stack all mounted terminals in the same area; only .active is visible.
     Keeping inactive ones in the DOM (display:none) preserves their xterm
     instance + scrollback, so re-activating a tab is instant — no replay. */
  .terminal-stack {
    flex: 1; min-height: 0; display: flex; flex-direction: column;
    position: relative; /* containing block for .resize-overlay */
  }
  .terminal-slot { flex: 1; min-height: 0; display: none; flex-direction: column; }
  .terminal-slot.active { display: flex; }
  .placeholder { flex: 1; display: grid; place-items: center; color: #888; font-size: 0.9rem; overflow: auto; padding: 12px; }
  .ph { max-width: 440px; text-align: center; }
  .ph-title { margin: 0 0 12px; color: #aaa; }
  .ph-actions { display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; margin-bottom: 12px; }
  .ph-actions button {
    padding: 6px 14px; border-radius: 4px; border: 1px solid #444; background: #2a2a2a; color: #ddd;
    cursor: pointer; font-size: 0.85rem;
  }
  .ph-actions button:hover { background: #333; color: #fff; }
  .ph-actions .ph-primary { background: #2b4f8a; border-color: #3a64a8; color: #fff; }
  .ph-actions .ph-primary:hover { background: #3361a8; }
  .ph-hint { margin: 6px 0 0; font-size: 0.78rem; line-height: 1.55; color: #7d7d7d; }
  .ph-hint code { font-family: Consolas, 'Cascadia Mono', monospace; background: #1e1e1e; padding: 0 4px; border-radius: 3px; color: #bbb; }

  /* Hides the TUI's intermediate clear-screen + redraw flash during PTY
     resize. Translucent so the user can sense the terminal is still there;
     pointer-events: none so a quick second resize (drag) still reaches the
     ResizeObserver-observed pane element underneath. */
  .resize-overlay {
    position: absolute;
    inset: 0;
    background: rgba(30, 30, 30, 0.88);
    display: flex; align-items: center; justify-content: center;
    gap: 10px;
    z-index: 50;
    pointer-events: none;
    color: #aaa;
    font-size: 0.82rem;
    letter-spacing: 0.2px;
  }
  .resize-overlay .spinner {
    width: 14px; height: 14px;
    border: 2px solid #333;
    border-top-color: #888;
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
