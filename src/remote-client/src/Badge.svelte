<script lang="ts">
  import { STATE_BADGE } from './tabState';
  import type { RemoteTabState } from './types';

  let { state }: { state: RemoteTabState } = $props();
  const badge = $derived(STATE_BADGE[state]);
</script>

{#if badge}
  <span class="badge {badge.tone}" data-state={state}>{badge.label}</span>
{/if}

<style>
  .badge {
    flex-shrink: 0;
    display: inline-block;
    padding: 2px 8px;
    border-radius: 10px;
    font-size: 12px;
    line-height: 18px;
    white-space: nowrap;
    border: 1px solid transparent;
  }
  .work {
    color: #9cc3ff;
    border-color: #2f5b9a;
    background: #1d2c44;
  }
  .done {
    color: #8fd18f;
    border-color: #3d6b3d;
    background: #1f2f1f;
  }
  .input {
    color: #ffb86b;
    border-color: #8a5a22;
    background: #3a2814;
    font-weight: 600;
  }
  .muted {
    color: #a0a0a0;
    border-color: #444;
    background: #2a2a2a;
  }
</style>
