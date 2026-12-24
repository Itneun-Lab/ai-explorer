<script lang="ts">
  import GroupSlot from './GroupSlot.svelte';
  import { groupsStore } from '../stores/groupsStore.svelte';
  import { slotCount, type TabGroup } from '../groups/groupModel';
  import { groupHex } from '../groups/groupColors';
  import { getInstance } from '../terminal/instanceRegistry';
  import { standbyFocus } from '../stores/standbyFocus.svelte';
  import { isStandby } from '../api/types';

  /** One 세로탭 그룹 = one screen: a 2- or 4-slot grid, one tab per slot. */
  let { group, current }: { group: TabGroup; current: boolean } = $props();

  const row = $derived(groupsStore.arrangement.slots.get(group.id) ?? []);
  const slots = $derived(Array.from({ length: slotCount(group.layout) }, (_, i) => i));
  // Maximize is CSS-only (like the pane layout): every slot stays mounted.
  // The maximized slot floats over the grid with a margin, the others stay
  // in place under a dimmed backdrop: seeing them there tells the user the
  // other CLIs are still running (a full-size slot hid that). Covered slots
  // count as not on screen (data-covered: workDone.isTabOnScreen), as
  // groupModel.shownIds has it.
  const max = $derived(current ? groupsStore.maximizedSlot : null);
  /** The group's colour as a thin line across the top — drawn over the
   *  slots, so it takes no room and changing it resizes nothing. */
  const hex = $derived(groupHex(group.color));

  /** Each slot keeps its own grid cell: the floating one leaves the grid's
   *  flow (position:absolute), which would otherwise move the others up. The
   *  floating one gets none, so the whole grid is what its inset measures from. */
  const col = (i: number): number => (i % 2) + 1;
  const rowOf = (i: number): number => (group.layout === 'four' ? Math.floor(i / 2) + 1 : 1);

  /** 원래 크기로 from the backdrop: the click took the keyboard to a button
   *  that is gone now; give it back to the slot's tab (as GroupSlot's own
   *  toggle does). */
  function restore(): void {
    if (max === null) return;
    const s = row[max] ?? null;
    groupsStore.toggleMaximize(max);
    if (!s) return;
    if (s.status === 'running') getInstance(s.id)?.focus();
    else if (isStandby(s)) standbyFocus.request();
  }
</script>

<div class="grid {group.layout}" class:maxed={max !== null} class:colored={!!hex} style:--g={hex ?? undefined}>
  {#each slots as i (i)}
    <div class="cell" class:pop={max === i} class:covered={max !== null && max !== i}
      data-covered={max !== null && max !== i ? '' : undefined}
      style:grid-column={max === i ? undefined : col(i)} style:grid-row={max === i ? undefined : rowOf(i)}>
      <GroupSlot session={row[i] ?? null} groupId={group.id} layout={group.layout} slot={i} {current} maximizable={true} />
    </div>
  {/each}
  {#if max !== null}
    <button class="backdrop" aria-label="원래 크기로" title="원래 크기로" onclick={restore}></button>
  {/if}
</div>

<style>
  .grid { position: relative; flex: 1; display: grid; gap: 2px; min-height: 0; min-width: 0; }
  .grid.colored::before {
    content: ''; position: absolute; left: 0; right: 0; top: 0; height: 2px; z-index: 5;
    background: var(--g); pointer-events: none;
  }
  .grid.four { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; }
  .grid.two { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr; }
  .cell { display: flex; min-height: 0; min-width: 0; }
  /* A covered slot is its own stacking context at 0, so its own overlays
   * (search bar, loading cover: z 40-45) stay under the backdrop. Their
   * sizes don't change, so their PTYs aren't resized. */
  .cell.covered { position: relative; z-index: 0; }
  /* Above the 세로탭 rail (z 40) so a dialog opened inside the floating slot
   * (they are trapped at its level) isn't drawn under the rail; below the
   * title bar panels (z 45). */
  .backdrop {
    position: absolute; inset: 0; z-index: 41; border: 0; padding: 0; margin: 0;
    background: rgba(0, 0, 0, 0.5); cursor: zoom-out;
  }
  .cell.pop {
    position: absolute; z-index: 42;
    inset: clamp(12px, 3vh, 32px) clamp(16px, 3vw, 48px);
    border-radius: 6px; overflow: hidden;
    box-shadow: 0 12px 40px rgba(0, 0, 0, 0.65), 0 0 0 1px #3a3a3a;
  }
</style>
