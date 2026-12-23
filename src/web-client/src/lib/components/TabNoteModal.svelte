<script lang="ts">
  import { sessionsStore } from '../stores/sessionsStore.svelte';
  import { tabNoteStore, TAB_NOTE_MAX } from '../stores/tabNoteStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { TOOL_LABELS } from '../constants';

  /** 탭 메모 popup. Mounted while tabNoteStore.sid is set; the tab is looked
   *  up once, so a refresh while typing doesn't reset the text. */
  const sid = tabNoteStore.sid;
  const tab = sid ? sessionsStore.sessions.find((s) => s.id === sid) ?? null : null;
  const title = tab ? `메모 — ${tab.tabLabel ?? TOOL_LABELS[tab.tool]}` : '메모';
  const initial = tab?.tabNote ?? '';

  let value = $state(initial);
  let saving = $state(false);
  let el: HTMLTextAreaElement | undefined = $state(undefined);

  $effect(() => {
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  });

  async function save(): Promise<void> {
    if (!sid || saving) return;
    if (value === initial) { tabNoteStore.close(); return; }
    saving = true;
    try {
      await sessionsStore.setNote(sid, value);
      tabNoteStore.close();
      toastStore.show(value.trim() === '' ? '메모를 지웠습니다.' : '메모를 저장했습니다.');
    } catch (err) {
      toastStore.show(`메모 저장 실패: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      saving = false;
    }
  }

  function onKey(e: KeyboardEvent): void {
    // Keys stay in the popup: the terminal behind must not see them.
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); tabNoteStore.close(); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); void save(); }
  }
</script>

<div class="overlay" onclick={() => tabNoteStore.close()} role="presentation">
  <div class="modal" onclick={(e) => e.stopPropagation()} onkeydown={onKey} role="dialog" aria-label={title} tabindex="-1">
    <h3 title={title}>{title}</h3>
    <textarea
      bind:this={el}
      bind:value
      maxlength={TAB_NOTE_MAX}
      rows="8"
      spellcheck="false"
      placeholder="이 탭에서 기억해 둘 것 — 예: 시험은 docs/…/test-plan.md 기준"
    ></textarea>
    <div class="foot">
      <span class="hint">Ctrl+Enter 저장 · Esc 취소 · 비우고 저장하면 메모 삭제</span>
      <span class="count" class:full={value.length >= TAB_NOTE_MAX}>{value.length}/{TAB_NOTE_MAX}</span>
    </div>
    <div class="actions">
      <button class="primary" onclick={() => void save()} disabled={saving}>저장</button>
      <button onclick={() => tabNoteStore.close()}>취소</button>
    </div>
  </div>
</div>

<style>
  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.65); display: grid; place-items: center; z-index: 50; }
  .modal { background: #2a2a2a; color: #ddd; padding: 1.25rem 1.5rem; border-radius: 8px; width: min(560px, 92vw); }
  .modal:focus { outline: none; }
  h3 { margin: 0 0 0.8rem 0; font-size: 1rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  textarea {
    width: 100%; box-sizing: border-box; padding: 0.5rem; resize: vertical; min-height: 120px; max-height: 60vh;
    background: #1e1e1e; border: 1px solid #444; color: #ddd; border-radius: 4px;
    font: inherit; font-size: 0.9rem; line-height: 1.5;
  }
  textarea:focus { outline: none; border-color: #4080ff; }
  .foot { display: flex; justify-content: space-between; gap: 8px; margin-top: 0.4rem; font-size: 0.75rem; color: #888; }
  .count.full { color: #e0a040; }
  .actions { margin-top: 0.9rem; display: flex; gap: 8px; justify-content: flex-end; }
  button { padding: 0.4rem 0.9rem; border: 0; border-radius: 4px; cursor: pointer; background: #3a3a3a; color: #ddd; }
  button.primary { background: #4080ff; color: white; }
  button:disabled { opacity: 0.6; cursor: default; }
</style>
