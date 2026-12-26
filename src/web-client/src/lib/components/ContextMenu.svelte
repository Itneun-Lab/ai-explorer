<script lang="ts">
  import { onEscRelease } from '../escRelease';
  import { giveKeyboardBack } from '../terminal/keyboard';
  import type { Snippet } from 'svelte';

  let { x, y, items, onSelect, onClose, onKeyboardBack, extra, extraAt }:
    { x: number; y: number;
      items: { label: string; action: string; danger?: boolean }[];
      onSelect: (action: string) => void;
      onClose: () => void;
      /** Closed with Esc, or an item clicked that opened nothing: the
       *  keyboard is on whatever was right-clicked (a tab), or nowhere. The
       *  screen gives it back to its terminal. */
      onKeyboardBack?: (() => void) | undefined;
      /** Extra content (e.g. colour swatches), placed before items[extraAt] (default: last). */
      extra?: Snippet | undefined;
      extraAt?: number | undefined; } = $props();
  const at = $derived(Math.max(0, Math.min(extraAt ?? items.length, items.length)));

  // Keep the menu inside the window: open upward when it doesn't fit below
  // the click (a right-click near the bottom put the last items off-screen),
  // and pull it left at the right edge.
  let el = $state<HTMLDivElement | undefined>(undefined);
  let size = $state({ w: 0, h: 0 });
  $effect(() => {
    void items.length; void x; void y;
    if (!el) return;
    const r = el.getBoundingClientRect();
    size = { w: r.width, h: r.height };
  });
  const M = 4;
  const left = $derived(Math.max(M, Math.min(x, window.innerWidth - size.w - M)));
  const top = $derived.by(() => {
    if (y + size.h <= window.innerHeight - M) return y;
    if (y - size.h >= M) return y - size.h;
    return Math.max(M, window.innerHeight - size.h - M);
  });

  function onKey(e: KeyboardEvent): void {
    if (e.key !== 'Escape') return;
    onClose();
    if (onKeyboardBack) onEscRelease(onKeyboardBack);
  }

  function pick(e: MouseEvent, action: string): void {
    onSelect(action);
    onClose();
    // Not when picked with Enter (detail 0): held, it would repeat into the CLI.
    if (onKeyboardBack && e.detail > 0) giveKeyboardBack(onKeyboardBack);
  }
</script>

<svelte:window onclick={onClose} onkeydown={onKey} onblur={onClose} />

<div class="menu" bind:this={el} style:left={`${left}px`} style:top={`${top}px`} onclick={(e) => e.stopPropagation()} role="menu">
  {#each items as item, i}
    {#if extra && i === at}<div class="sep"></div>{@render extra()}<div class="sep"></div>{/if}
    <button class:danger={item.danger} onclick={(e) => pick(e, item.action)}>
      {item.label}
    </button>
  {/each}
  {#if extra && at === items.length}<div class="sep"></div>{@render extra()}{/if}
</div>

<style>
  .menu { position: fixed; background: #2a2a2a; border: 1px solid #444; border-radius: 4px;
          box-shadow: 0 4px 12px rgba(0,0,0,0.4); min-width: 140px; z-index: 70; /* above the tab list dropdown (60) */ padding: 4px; }
  button { display: block; width: 100%; text-align: left; background: none; border: 0; color: #ddd;
           padding: 6px 10px; cursor: pointer; font-size: 0.85rem; border-radius: 3px; }
  button:hover { background: #4080ff; color: white; }
  button.danger { color: #ff6b6b; }
  button.danger:hover { background: #802424; color: white; }
  .sep { height: 1px; margin: 4px 2px; background: #3c3c3c; }
</style>
