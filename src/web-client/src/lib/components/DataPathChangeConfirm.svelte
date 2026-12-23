<script lang="ts">
  import { DATA_PATH_CHANGE_NOTES } from '../onboarding';

  /**
   * Confirmation before the data folder actually changes (setup guide and
   * Settings). It decides where every new tab's log and new project goes, so
   * the user sees exactly what will and won't happen before it applies.
   * Enter does NOT confirm — the change has to be a deliberate click.
   */
  let { from, to, onConfirm, onCancel }:
    { from: string; to: string; onConfirm: () => void; onCancel: () => void } = $props();

  function onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel(); }
  }
</script>

<svelte:window onkeydown={onKey} />

<div class="overlay" onclick={onCancel} role="presentation">
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div class="modal" onclick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" tabindex="-1" aria-labelledby="dp-title">
    <h3 id="dp-title">⚠ 데이터 폴더를 변경합니다</h3>
    <div class="paths">
      <div><span class="k">현재</span><code>{from}</code></div>
      <div><span class="k">변경</span><code class="to">{to}</code></div>
    </div>
    <ul>
      {#each DATA_PATH_CHANGE_NOTES as note (note)}<li>{note}</li>{/each}
    </ul>
    <p class="hint">기존 데이터를 계속 쓰려면 파일 탐색기에서 직접 새 폴더로 옮겨야 합니다.</p>
    <div class="actions">
      <button onclick={onCancel}>취소</button>
      <button class="danger" onclick={onConfirm}>데이터 폴더 변경</button>
    </div>
  </div>
</div>

<style>
  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.7); display: grid; place-items: center; z-index: 90; }
  .modal {
    background: #2a2a2a; color: #ddd; padding: 1.4rem 1.5rem; border-radius: 8px;
    width: min(520px, calc(100vw - 32px)); border: 1px solid #7a5a1e;
  }
  h3 { margin: 0 0 0.8rem 0; color: #f0c060; }
  .paths { display: grid; gap: 4px; margin-bottom: 0.8rem; font-size: 0.85rem; }
  .paths div { display: flex; gap: 8px; align-items: baseline; min-width: 0; }
  .k { color: #999; flex-shrink: 0; width: 2.5em; }
  code { background: #1e1e1e; padding: 2px 6px; border-radius: 3px; overflow-wrap: anywhere; font-family: Consolas, "Cascadia Mono", monospace; }
  code.to { color: #f0c060; }
  ul { margin: 0 0 0.6rem 0; padding-left: 1.2rem; font-size: 0.85rem; color: #ccc; line-height: 1.55; }
  .hint { margin: 0 0 1rem 0; font-size: 0.8rem; color: #999; }
  .actions { display: flex; gap: 8px; justify-content: flex-end; }
  button { padding: 0.5rem 1rem; border: 0; border-radius: 4px; cursor: pointer; background: #3a3a3a; color: #ddd; }
  button.danger { background: #b5651d; color: #fff; }
  button.danger:hover { background: #c87526; }
</style>
