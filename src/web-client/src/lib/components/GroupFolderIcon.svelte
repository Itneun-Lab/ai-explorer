<script lang="ts">
  import { groupHex } from '../groups/groupColors';

  /** A group's folder, in its colour (uncoloured groups keep the gold one). */
  let { color = null, size = 14 }: { color?: string | null | undefined; size?: number } = $props();
  const hex = $derived(groupHex(color));
</script>

<svg class="folder" width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true" style:color={hex ?? undefined}>
  <path d="M2 6V4a1 1 0 0 1 1-1h5l2 2h7a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V6Z"
        stroke="currentColor" stroke-width="1.4" fill="currentColor" fill-opacity=".12" />
  <path d="M2 7h16" stroke="currentColor" stroke-width="1.4" />
</svg>

<style>
  .folder { color: #d7b45a; flex-shrink: 0; }
</style>
