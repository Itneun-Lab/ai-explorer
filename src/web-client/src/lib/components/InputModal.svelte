<script lang="ts">
  let { title, placeholder = '', initial = '', error = null,
        onConfirm, onCancel }:
    { title: string; placeholder?: string; initial?: string; error?: string | null;
      onConfirm: (v: string) => void; onCancel: () => void; } = $props();

  let value = $state(initial);
  let inputEl: HTMLInputElement | undefined = $state(undefined);

  $effect(() => { inputEl?.focus(); inputEl?.select(); });

  function submit(): void {
    const trimmed = value.trim();
    if (trimmed.length === 0) return;
    onConfirm(trimmed);
  }

  function onKey(e: KeyboardEvent): void {
    if (e.key === 'Enter') { e.preventDefault(); submit(); }
    else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
  }
</script>

<div class="overlay" onclick={onCancel} role="presentation">
  <div class="modal" onclick={(e) => e.stopPropagation()} role="dialog">
    <h3>{title}</h3>
    <input bind:this={inputEl} bind:value placeholder={placeholder} onkeydown={onKey} />
    {#if error}<p class="error">{error}</p>{/if}
    <div class="actions">
      <button class="primary" onclick={submit}>확인</button>
      <button onclick={onCancel}>취소</button>
    </div>
  </div>
</div>

<style>
  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.65); display: grid; place-items: center; z-index: 50; }
  .modal { background: #2a2a2a; color: #ddd; padding: 1.5rem; border-radius: 8px; min-width: 360px; }
  h3 { margin: 0 0 1rem 0; font-size: 1rem; }
  input { width: 100%; padding: 0.5rem; background: #1e1e1e; border: 1px solid #444; color: #ddd; border-radius: 4px; font-size: 0.95rem; }
  .error { color: #ff6060; font-size: 0.85rem; margin: 0.5rem 0 0 0; }
  .actions { margin-top: 1rem; display: flex; gap: 8px; justify-content: flex-end; }
  button { padding: 0.4rem 0.9rem; border: 0; border-radius: 4px; cursor: pointer; background: #3a3a3a; color: #ddd; }
  button.primary { background: #4080ff; color: white; }
</style>
