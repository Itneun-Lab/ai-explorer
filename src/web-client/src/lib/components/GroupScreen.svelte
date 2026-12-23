<script lang="ts">
  import GroupSlot from './GroupSlot.svelte';
  import { groupsStore } from '../stores/groupsStore.svelte';
  import { slotCount, type TabGroup } from '../groups/groupModel';
  import { groupHex } from '../groups/groupColors';

  /** One 세로탭 그룹 = one screen: a 2- or 4-slot grid, one tab per slot. */
  let { group, current }: { group: TabGroup; current: boolean } = $props();

  const row = $derived(groupsStore.arrangement.slots.get(group.id) ?? []);
  const slots = $derived(Array.from({ length: slotCount(group.layout) }, (_, i) => i));
  // Maximize is CSS-only (like the pane layout): every slot stays mounted.
  const max = $derived(current ? groupsStore.maximizedSlot : null);
  /** The group's colour as a thin line across the top — drawn over the
   *  slots, so it takes no room and changing it resizes nothing. */
  const hex = $derived(groupHex(group.color));
</script>

<div class="grid {group.layout}" class:maxed={max !== null} class:colored={!!hex} style:--g={hex ?? undefined}>
  {#each slots as i (i)}
    <div class="cell" class:hidden={max !== null && max !== i}>
      <GroupSlot session={row[i] ?? null} groupId={group.id} layout={group.layout} slot={i} {current} maximizable={true} />
    </div>
  {/each}
</div>

<style>
  .grid { position: relative; flex: 1; display: grid; gap: 2px; min-height: 0; min-width: 0; }
  .grid.colored::before {
    content: ''; position: absolute; left: 0; right: 0; top: 0; height: 2px; z-index: 5;
    background: var(--g); pointer-events: none;
  }
  .grid.four { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; }
  .grid.two { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr; }
  .grid.maxed { grid-template-columns: 1fr; grid-template-rows: 1fr; }
  .cell { display: flex; min-height: 0; min-width: 0; }
  .cell.hidden { display: none; }
</style>
