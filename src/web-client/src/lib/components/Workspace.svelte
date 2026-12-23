<script lang="ts">
  import Pane from './Pane.svelte';
  import { layoutStore, type PaneId } from '../stores/layoutStore.svelte';

  const max = $derived(layoutStore.maximizedPaneId);

  const FOUR: PaneId[] = ['pane-top-left', 'pane-top-right', 'pane-bottom-left', 'pane-bottom-right'];
  const TWO: PaneId[] = ['pane-left', 'pane-right'];

  // Maximize is CSS-only: every pane of the layout stays mounted and the
  // others are hidden. Re-rendering a solo <Pane> (the old approach)
  // unmounted every terminal on maximize AND restore, and each remount
  // re-attached with a full event-log replay — tens of MB per long-lived
  // tab, blocking the daemon (main process) and re-parsing it all in xterm.
  // Hidden panes measure as a sliver, which Pane already refuses to push to
  // the PTY, so the CLIs don't see a resize until the pane comes back.
  const panes = $derived(layoutStore.mode === 'four' ? FOUR : layoutStore.mode === 'two' ? TWO : null);
</script>

{#if panes}
  <div class={layoutStore.mode} class:maxed={max !== null}>
    {#each panes as id (id)}
      <div class="cell" class:hidden={max !== null && max !== id}>
        <Pane paneId={id} />
      </div>
    {/each}
  </div>
{:else}
  <div class="single">
    <Pane paneId="pane-only" />
  </div>
{/if}

<style>
  .single { flex: 1; display: flex; min-height: 0; }
  .single > :global(.pane) { flex: 1; }
  .four {
    flex: 1; display: grid;
    grid-template-columns: 1fr 1fr;
    grid-template-rows: 1fr 1fr;
    gap: 2px;
    min-height: 0;
  }
  .two {
    flex: 1; display: grid;
    grid-template-columns: 1fr 1fr;
    grid-template-rows: 1fr;
    gap: 2px;
    min-height: 0;
  }
  /* Maximized: one track; the only displayed cell auto-places into it. */
  .four.maxed, .two.maxed {
    grid-template-columns: 1fr;
    grid-template-rows: 1fr;
  }
  .cell { display: flex; min-height: 0; min-width: 0; }
  .cell > :global(.pane) { flex: 1; }
  .cell.hidden { display: none; }
</style>
