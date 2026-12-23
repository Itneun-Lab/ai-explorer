<script lang="ts">
  import { untrack } from 'svelte';
  import { groupsStore } from '../stores/groupsStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { groupUi } from '../groups/groupUi.svelte';
  import { nameTaken, type TabGroup } from '../groups/groupModel';

  /** In-place name field on a 세로탭 group row. A new group opens here with
   *  its default name selected, so typing replaces it right away.
   *  Enter keeps an invalid name in the field with a message; blur saves a
   *  valid name and otherwise puts the old one back (focus is never trapped). */
  let { group }: { group: TabGroup } = $props();

  let draft = $state(untrack(() => group.name));
  let error = $state<string | null>(null);
  let inputEl: HTMLInputElement | undefined = $state(undefined);
  let settled = false;

  $effect(() => {
    if (!inputEl) return;
    inputEl.focus({ preventScroll: true });
    inputEl.select();
    inputEl.scrollIntoView({ block: 'nearest' });
  });

  function problem(name: string): string | null {
    if (!name.trim()) return '그룹 이름을 입력하세요.';
    if (nameTaken(groupsStore.groups, name, group.id)) return '이미 사용 중인 그룹 이름입니다.';
    return null;
  }

  async function finish(via: 'enter' | 'blur'): Promise<void> {
    if (settled) return;
    const p = problem(draft);
    if (p && via === 'enter') { error = p; return; }
    settled = true;
    groupUi.endRename(group.id);
    if (p) {
      if (draft.trim()) toastStore.show('이미 사용 중인 그룹 이름이라 이름 바꾸기를 취소했습니다.');
      return;
    }
    if (draft.trim() === group.name) return; // e.g. a new group's "그룹 3" confirmed as is
    try { await groupsStore.rename(group.id, draft); }
    catch (e) { toastStore.show(`이름 바꾸기 실패: ${e instanceof Error ? e.message : String(e)}`); }
  }

  function cancel(): void {
    settled = true;
    groupUi.endRename(group.id);
  }

  function onKey(e: KeyboardEvent): void {
    // The row turns Enter/Space into "show this group" — keep typing here.
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); cancel(); return; }
    if (e.key === 'Enter') {
      if (e.isComposing || e.keyCode === 229) return; // 한글 조합 중의 Enter
      e.preventDefault();
      void finish('enter');
    }
  }
</script>

<span class="editor">
  <input
    bind:this={inputEl}
    bind:value={draft}
    class:invalid={!!error}
    aria-label="그룹 이름"
    aria-invalid={!!error}
    maxlength="60"
    spellcheck="false"
    oninput={() => (error = null)}
    onkeydown={onKey}
    onclick={(e) => e.stopPropagation()}
    ondblclick={(e) => e.stopPropagation()}
    oncontextmenu={(e) => e.stopPropagation()}
    onblur={() => void finish('blur')}
  />
  {#if error}<span class="err" role="alert">{error}</span>{/if}
</span>

<style>
  .editor { position: relative; flex: 1; min-width: 0; display: flex; }
  input {
    flex: 1; min-width: 0; height: 20px; padding: 0 5px; border: 1px solid #4080ff; border-radius: 3px;
    background: #1e1e1e; color: #fff; font: inherit; font-size: 0.82rem; outline: none; user-select: text;
  }
  input.invalid { border-color: #e06c6c; }
  .err {
    position: absolute; left: 0; top: calc(100% + 3px); z-index: 5; white-space: nowrap;
    padding: 3px 7px; border-radius: 3px; background: #5a1f1f; color: #ffd6d6; font-size: 0.74rem;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4);
  }
</style>
