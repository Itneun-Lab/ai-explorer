<script lang="ts">
  import { qrModel } from '../qr';

  /** Dark modules on a white square with a quiet zone (scanners need it, even on a dark UI). */
  let { text, label, size = 148 }: { text: string; label: string; size?: number } = $props();

  const model = $derived(qrModel(text));
</script>

{#if model}
  <svg
    class="qr"
    role="img"
    aria-label={label}
    width={size}
    height={size}
    viewBox="0 0 {model.size} {model.size}"
    shape-rendering="crispEdges"
  >
    <rect width={model.size} height={model.size} fill="#fff" />
    <path d={model.d} fill="#000" />
  </svg>
{/if}

<style>
  .qr { display: block; flex-shrink: 0; border-radius: 4px; }
</style>
