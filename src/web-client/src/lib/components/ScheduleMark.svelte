<script lang="ts">
  import { scheduleStore } from '../stores/scheduleStore.svelte';
  import { markTitle } from '../scheduleFormat';

  /** A tab with a schedule that is on: a small clock, its times on hover.
   *  Nothing for other tabs. */
  let { sid }: { sid: string } = $props();
  const list = $derived(scheduleStore.activeFor(sid));
</script>

{#if list.length > 0}
  <span class="sm" title={markTitle(list, Date.now())} aria-label="예약 있음">
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.6"/>
      <path d="M8 4.4V8l2.4 1.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
    </svg>
  </span>
{/if}

<style>
  .sm {
    flex-shrink: 0;
    margin-left: 5px;
    display: inline-flex;
    align-items: center;
    color: #8fb3e8;
    line-height: 1;
  }
</style>
