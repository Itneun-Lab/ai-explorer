<script lang="ts">
  import { toastStore } from '../stores/toastStore.svelte';
</script>

{#if toastStore.message}
  <button class="toast" onclick={() => toastStore.dismiss()}>{toastStore.message}</button>
{/if}

<style>
  .toast { position: fixed; right: 18px; bottom: 18px; z-index: 100;
           max-width: 420px; padding: 10px 14px;
           background: #1f3a2a; border: 1px solid rgba(96,220,130,0.7); border-radius: 6px;
           color: #ddd; font-size: 12px; line-height: 1.4; text-align: left; cursor: pointer;
           box-shadow: 0 10px 24px rgba(0,0,0,0.35); }
  .toast:hover { background: #244833; }
</style>
