<script lang="ts">
  let { title, message, confirmLabel = '확인', cancelLabel = '취소', onConfirm, onCancel }:
    { title: string; message: string; confirmLabel?: string; cancelLabel?: string;
      onConfirm: () => void; onCancel: () => void; } = $props();

  function onKey(e: KeyboardEvent): void {
    if (e.key === 'Enter') { e.preventDefault(); onConfirm(); }
    else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
  }
</script>

<svelte:window onkeydown={onKey} />

<div class="overlay" onclick={onCancel} role="presentation">
  <div class="modal" onclick={(e) => e.stopPropagation()} role="dialog">
    <h3>{title}</h3>
    <p>{message}</p>
    <div class="actions">
      <button class="primary" onclick={onConfirm}>{confirmLabel}</button>
      <button onclick={onCancel}>{cancelLabel}</button>
    </div>
  </div>
</div>

<style>
  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.65); display: grid; place-items: center; z-index: 50; }
  .modal { background: #2a2a2a; color: #ddd; padding: 1.5rem; border-radius: 8px; min-width: 360px; max-width: 480px; }
  h3 { margin: 0 0 0.5rem 0; }
  p { margin: 0 0 1rem 0; color: #bbb; white-space: pre-line; }
  .actions { display: flex; gap: 8px; justify-content: flex-end; }
  button { padding: 0.4rem 0.9rem; border: 0; border-radius: 4px; cursor: pointer; background: #3a3a3a; color: #ddd; }
  button.primary { background: #4080ff; color: white; }
</style>
