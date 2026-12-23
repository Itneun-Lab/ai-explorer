<script lang="ts">
  import { settingsStore } from '../stores/settingsStore.svelte';
  import { cachedLastScreen, fitLines, loadLastScreen, terminalCell } from '../terminal/lastScreen';
  import { DEFAULT_TERMINAL_FONT_SIZE, clampLineHeight, normalizeFontFamily } from '../terminal/appearance';
  import { isStandby, type SessionRow } from '../api/types';
  import { standbyFocus } from '../stores/standbyFocus.svelte';

  /**
   * A closed tab's place on screen: its last screen, faintly, behind a card
   * that reopens it. Two kinds:
   *  - closed (the user or the old idle rule ended it): "다시 열기".
   *  - 대기 (the app put it to rest, isStandby): the first key typed here, or
   *    the button, reopens it on the same conversation. That key only wakes
   *    the tab; it is not sent to the CLI.
   */
  let { session, show, measure, keyed, busy, onreopen }: {
    session: SessionRow;
    /** This screen is on display (the picture is read only then). */
    show: boolean;
    measure: () => { cols: number; rows: number };
    /** Take the keyboard: the tab is the focused pane's or slot's. */
    keyed: boolean;
    /** Reopening is under way. */
    busy: boolean;
    onreopen: () => void;
  } = $props();

  const standby = $derived(isStandby(session));
  let el: HTMLElement | undefined = $state(undefined);

  // ─── The last screen ────────────────────────────────────────────────────
  // Rebuilt from the tab's log (terminal/lastScreen.ts), so it shows however
  // the tab was closed. After a short wait: auto-restore at startup replaces
  // shown closed tabs right away, and their logs need not be read.
  const GHOST_DELAY_MS = 800;
  let ghost = $state<{ sid: string; lines: string[] } | null>(null);
  $effect(() => {
    const sid = show ? session.id : null;
    if (!sid) return;
    const hit = cachedLastScreen(sid);
    if (hit) { ghost = { sid, lines: hit }; return; }
    let cancelled = false;
    const t = setTimeout(() => {
      loadLastScreen(sid, measure())
        .then((lines) => { if (!cancelled && lines) ghost = { sid, lines }; })
        .catch(() => { /* no picture; the card alone still works */ });
    }, GHOST_DELAY_MS);
    return () => { cancelled = true; clearTimeout(t); };
  });
  // Drawn in the terminal's own cells, from the top-left like the terminal;
  // a smaller area keeps the latest rows.
  const ghostFont = $derived.by(() => {
    const family = normalizeFontFamily(settingsStore.terminalFontFamily);
    const size = DEFAULT_TERMINAL_FONT_SIZE;
    return { family, size, cell: terminalCell(family, size, clampLineHeight(settingsStore.terminalLineHeight)) };
  });
  let h = $state(0);
  const ghostLines = $derived(
    ghost && ghost.sid === session.id && h > 0 ? fitLines(ghost.lines, h / ghostFont.cell.h) : null,
  );

  // ─── 대기: the first key reopens ─────────────────────────────────────────
  // The keyboard comes here when the tab becomes the focused one (as a
  // terminal would take it), or when asked again (standbyFocus: a click on
  // the tab that was already active), unless a text field, a dialog, a menu
  // or a list (the tab switcher) has it or is open. Another terminal's input
  // box is not a text field: moving to this pane (Alt+2) takes the keyboard
  // from it, or keys meant to wake this tab would go to that CLI.
  $effect(() => {
    void standbyFocus.tick;
    if (!keyed || !standby || !el) return;
    if (overlayOpen()) return;
    const a = document.activeElement as HTMLElement | null;
    if (a && a !== document.body && !a.closest('.terminal-container')
      && (a.tagName === 'INPUT' || a.tagName === 'SELECT' || a.tagName === 'TEXTAREA'
        || a.isContentEditable || a.closest('[role="dialog"], [role="menu"], [role="listbox"]'))) return;
    el.focus({ preventScroll: true });
  });

  /** A dialog or menu is up: its keys (Enter to confirm) are not for here. */
  function overlayOpen(): boolean {
    return document.querySelector('[role="dialog"], [role="menu"]') !== null;
  }

  /** A key that starts typing: printable, Enter, Space, or an IME's first. */
  function wakes(e: KeyboardEvent): boolean {
    if (e.ctrlKey || e.altKey || e.metaKey) return false;
    return e.key === 'Enter' || e.key === 'Process' || e.isComposing || [...e.key].length === 1;
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (!standby || busy || !wakes(e) || overlayOpen()) return;
    e.preventDefault();
    e.stopPropagation();
    onreopen();
  }
</script>

<!-- Takes keys like the terminal it stands in for (대기: the first key reopens). -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="closed" bind:this={el} bind:clientHeight={h} tabindex="-1" role="group"
     aria-label={standby ? '대기 중인 탭' : '닫힌 탭'} onkeydown={onKeyDown}>
  {#if ghostLines}
    <div class="ghost" aria-hidden="true">
      <pre style:font-family={ghostFont.family} style:font-size="{ghostFont.size}px"
           style:line-height="{ghostFont.cell.h}px"
           style:letter-spacing="{ghostFont.cell.spacing}px">{ghostLines.join('\n')}</pre>
    </div>
  {/if}
  <div class="ph" class:over-ghost={!!ghostLines}>
    {#if standby}
      <p class="ph-title">대기 중입니다. 메모리를 비워 두었습니다.</p>
      <p class="ph-key">{busy ? '여는 중…' : '키를 누르면 같은 대화로 이어서 시작합니다.'}</p>
      <div class="ph-actions">
        <button class="ph-primary" disabled={busy} onclick={(e) => { e.stopPropagation(); onreopen(); }}>
          {busy ? '여는 중…' : '이어서 시작'}
        </button>
      </div>
      <p class="ph-hint">누른 키는 CLI로 보내지 않습니다.{ghostLines ? ' 뒤에 흐리게 보이는 글자는 대기 직전 화면입니다.' : ''}</p>
    {:else}
      <p class="ph-title">세션이 닫혀 있습니다.</p>
      <div class="ph-actions">
        <button class="ph-primary" disabled={busy} onclick={(e) => { e.stopPropagation(); onreopen(); }}>
          {busy ? '여는 중…' : '다시 열기 (대화 이어서)'}
        </button>
      </div>
      {#if ghostLines}<p class="ph-hint">뒤에 흐리게 보이는 글자는 닫히기 직전 화면입니다.</p>{/if}
    {/if}
  </div>
</div>

<style>
  .closed {
    flex: 1; min-height: 0; display: grid; place-items: center; color: #888; font-size: 0.9rem;
    padding: 12px; position: relative; overflow: hidden; outline: none;
  }
  .ph { max-width: 440px; text-align: center; }
  .ph-title { margin: 0 0 12px; color: #aaa; }
  .ph-key { margin: -4px 0 12px; color: #d7a64a; }
  .ph-actions { display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; margin-bottom: 12px; }
  .ph-actions button {
    padding: 6px 14px; border-radius: 4px; border: 1px solid #444; background: #2a2a2a; color: #ddd;
    cursor: pointer; font-size: 0.85rem;
  }
  .ph-actions button:hover { background: #333; color: #fff; }
  .ph-actions button:disabled { opacity: 0.6; cursor: default; }
  .ph-actions .ph-primary { background: #2b4f8a; border-color: #3a64a8; color: #fff; }
  .ph-actions .ph-primary:hover { background: #3361a8; }
  .ph-hint { margin: 6px 0 0; font-size: 0.78rem; line-height: 1.55; color: #7d7d7d; }
  /* The last screen where the terminal was (top-left, no padding). */
  .ghost { position: absolute; inset: 0; overflow: hidden; pointer-events: none; user-select: none; }
  .ghost pre { margin: 0; white-space: pre; color: #8c8c8c; opacity: 0.4; }
  .ph.over-ghost {
    position: relative; z-index: 1; padding: 14px 20px; border-radius: 6px;
    background: rgba(30, 30, 30, 0.88); border: 1px solid #3a3a3a; box-shadow: 0 4px 18px rgba(0, 0, 0, 0.45);
  }
  .ph.over-ghost .ph-actions { margin-bottom: 6px; }
  .closed:focus-visible .ph.over-ghost, .closed:focus .ph { outline: none; }
</style>
