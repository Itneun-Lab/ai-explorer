<script lang="ts">
  import { onMount, onDestroy } from 'svelte';

  let {
    onHelp, onSettings, onUsage, usageOpen = false, onAbout, onSessions, sessionsOpen = false,
    onSchedules, schedulesOpen = false, schedulesOn = false,
  }: {
    onHelp: () => void;
    onSettings: () => void;
    /** Toggles the 예약 작업 panel. */
    onSchedules?: (() => void) | undefined;
    schedulesOpen?: boolean;
    /** A schedule is on: a small dot on the button. */
    schedulesOn?: boolean;
    /** Toggles the 사용량 panel. */
    onUsage?: (() => void) | undefined;
    usageOpen?: boolean;
    onAbout: () => void;
    /** Toggles the 실행 중인 세션 panel. */
    onSessions?: (() => void) | undefined;
    sessionsOpen?: boolean;
  } = $props();

  let maximized = $state<boolean>(false);
  let unsubscribe: (() => void) | null = null;

  onMount(() => {
    const host = (window as unknown as { aiExplorerHost?: {
      titlebar: {
        isMaximized?(): Promise<boolean>;
        onMaximizedChange(cb: (m: boolean) => void): () => void;
      };
    } }).aiExplorerHost;
    unsubscribe = host?.titlebar.onMaximizedChange((m) => { maximized = m; }) ?? null;
    // Initial state: a renderer reload (crash recovery, Ctrl+R) inside an
    // already-maximized window would otherwise assume windowed and misplace
    // the resize-strip button offset below.
    void host?.titlebar.isMaximized?.().then((m) => { maximized = m; });
  });

  onDestroy(() => { unsubscribe?.(); unsubscribe = null; });

  function minimize(): void {
    (window as unknown as { aiExplorerHost?: { titlebar: { minimize(): Promise<void> } } })
      .aiExplorerHost?.titlebar.minimize();
  }
  function toggleMaximize(): void {
    (window as unknown as { aiExplorerHost?: { titlebar: { toggleMaximize(): Promise<void> } } })
      .aiExplorerHost?.titlebar.toggleMaximize();
  }
  function close(): void {
    (window as unknown as { aiExplorerHost?: { titlebar: { close(): Promise<void> } } })
      .aiExplorerHost?.titlebar.close();
  }

  // Double-click on the drag region toggles maximize (matches OS behaviour
  // since frame:false strips Electron's automatic version).
  function onDragDblClick(): void { toggleMaximize(); }
</script>

<header class="titlebar" class:maximized>
  <div class="brand" ondblclick={onDragDblClick}>AI Explorer</div>

  <div class="drag-spacer" ondblclick={onDragDblClick}></div>

  <div class="actions">
    {#if onSessions}
      <!-- stopPropagation: the panel closes on outside clicks, and this
           click would otherwise reach its window listener. -->
      <button
        class:on={sessionsOpen}
        onclick={(e) => { e.stopPropagation(); onSessions(); }}
        title="실행 중인 세션 · 메모리" aria-label="실행 중인 세션"
      >
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
          <rect x="4" y="4" width="8" height="8" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/>
          <path d="M6 1.5v2M8 1.5v2M10 1.5v2M6 12.5v2M8 12.5v2M10 12.5v2M1.5 6h2M1.5 8h2M1.5 10h2M12.5 6h2M12.5 8h2M12.5 10h2"
                stroke="currentColor" stroke-width="1.1"/>
        </svg>
      </button>
    {/if}
    <button onclick={onAbout} title="앱 정보" aria-label="앱 정보">ℹ</button>
    {#if onSchedules}
      <!-- stopPropagation: as for the sessions button above. -->
      <button
        class="sched"
        class:on={schedulesOpen}
        onclick={(e) => { e.stopPropagation(); onSchedules(); }}
        title={schedulesOn ? '예약 작업 (켜진 예약 있음)' : '예약 작업'} aria-label="예약 작업"
      >
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.2"/>
          <path d="M8 4.2V8l2.6 1.6" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>
        </svg>
        {#if schedulesOn}<span class="dot" aria-hidden="true"></span>{/if}
      </button>
    {/if}
    {#if onUsage}
      <!-- stopPropagation: as for the sessions button above. -->
      <button
        class:on={usageOpen}
        onclick={(e) => { e.stopPropagation(); onUsage(); }}
        title="계정과 사용량" aria-label="사용량"
      >
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2 13h12v1H2v-1zm1-1V7h2v5H3zm4 0V3h2v9H7zm4 0V5h2v7h-2z" fill="currentColor"/>
        </svg>
      </button>
    {/if}
    <button onclick={onHelp} title="도움말">?</button>
    <button onclick={onSettings} title="설정">⚙</button>
  </div>

  <div class="divider" aria-hidden="true"></div>

  <div class="window-controls">
    <button class="wc" onclick={minimize} title="최소화" aria-label="최소화">
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
        <path d="M2 6 H10" stroke="currentColor" stroke-width="1.2"/>
      </svg>
    </button>
    <button class="wc" onclick={toggleMaximize} title={maximized ? '복원' : '최대화'} aria-label={maximized ? '복원' : '최대화'}>
      {#if maximized}
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <rect x="2" y="3" width="6" height="6" fill="none" stroke="currentColor" stroke-width="1.1"/>
          <rect x="4" y="1" width="6" height="6" fill="none" stroke="currentColor" stroke-width="1.1"/>
        </svg>
      {:else}
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <rect x="2" y="2" width="8" height="8" fill="none" stroke="currentColor" stroke-width="1.2"/>
        </svg>
      {/if}
    </button>
    <button class="wc close" onclick={close} title="닫기" aria-label="닫기">
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
        <path d="M3 3 L9 9 M9 3 L3 9" stroke="currentColor" stroke-width="1.2"/>
      </svg>
    </button>
  </div>
</header>

<style>
  .titlebar {
    display: flex; align-items: stretch;
    height: 32px;
    background: #1e1e1e; border-bottom: 1px solid #2c2c2c;
    user-select: none;
    -webkit-app-region: drag;
  }
  .brand {
    display: flex; align-items: center;
    padding: 0 12px;
    color: #ddd; font-weight: 600; letter-spacing: 0.3px; font-size: 0.85rem;
  }
  .drag-spacer { flex: 1; }
  .actions, .window-controls {
    display: flex; align-items: center; gap: 2px;
    padding: 0 6px;
    -webkit-app-region: no-drag;
  }
  .actions button, .window-controls button {
    background: transparent; border: 0; color: #aaa;
    height: 26px; min-width: 30px;
    padding: 0 8px; cursor: pointer; border-radius: 4px;
    display: inline-flex; align-items: center; justify-content: center;
    font-size: 0.9rem;
  }
  .actions button:hover { background: #2a2a2a; color: #ddd; }
  .actions button.on { background: #2f3a4a; color: #fff; }
  .actions button.sched { position: relative; }
  .sched .dot {
    position: absolute; top: 4px; right: 6px;
    width: 5px; height: 5px; border-radius: 50%; background: #4aa3ff;
  }
  .divider {
    width: 1px; margin: 6px 0; background: #2c2c2c;
  }
  .wc { border-radius: 0; min-width: 36px; height: 32px; padding: 0; color: #ccc; }
  .wc:hover { background: #2a2a2a; color: #fff; }
  .wc.close:hover { background: #c42b1c; color: #fff; }

  /* Frameless windows keep a ~5px resize hit-strip INSIDE the top edge that
     swallows clicks even over no-drag buttons (Chromium hit-tests resize
     borders before app regions). In windowed mode, drop the buttons below
     that strip so the visual target matches the clickable area. Maximized
     windows have no resize border — buttons keep the full height there so
     top-edge (Fitts) clicks still land. */
  .titlebar:not(.maximized) .actions,
  .titlebar:not(.maximized) .window-controls {
    align-items: flex-start;
    padding-top: 5px;
  }
  .titlebar:not(.maximized) .wc { height: 27px; }
</style>
