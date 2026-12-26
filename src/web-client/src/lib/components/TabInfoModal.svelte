<script lang="ts">
  import { HttpError } from '../api/httpClient';
  import type { TabInfo } from '../api/types';
  import { tabInfoStore } from '../stores/tabInfoStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { sessionsStore } from '../stores/sessionsStore.svelte';
  import { CLI_DEFAULT, tabInfoRows, toolLabel } from '../tabInfoText';

  /** 정보 보기 window. Mounted while tabInfoStore.sid is set (MainScreen);
   *  the info is asked for once, when it opens. */
  const sid = tabInfoStore.sid;
  let info = $state<TabInfo | null>(null);
  let error = $state<string | null>(null);
  let dialogEl: HTMLDivElement | undefined = $state(undefined);

  const MONO = new Set(['conversationId', 'cwd', 'command', 'id', 'logDir']);
  /** The tab's model and effort come from its row (the info has none); no row, no rows. */
  const tm = $derived.by(() => {
    const s = sessionsStore.sessions.find((x) => x.id === sid);
    return s ? { model: s.model ?? null, effort: s.effort ?? null } : undefined;
  });
  const rows = $derived(info ? tabInfoRows(info, tm) : []);
  const title = $derived(info ? `탭 정보 — ${info.tabLabel ?? toolLabel(info.tool)}` : '탭 정보');

  if (sid) {
    tabInfoStore.load(sid).then(
      (i) => { info = i; },
      (err: unknown) => {
        error = err instanceof HttpError && err.status === 404
          ? '이 탭을 찾을 수 없습니다. 다시 시작되었거나 닫힌 탭일 수 있습니다.'
          : `정보를 가져오지 못했습니다: ${err instanceof Error ? err.message : String(err)}`;
      },
    );
  }

  $effect(() => { dialogEl?.focus(); });

  async function copy(label: string, text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      toastStore.show(`복사했습니다: ${label}`);
    } catch (err) {
      toastStore.show(`복사 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Rows that are a folder of this tab: 열기 shows it in Explorer. */
  const FOLDERS: Record<string, (id: string) => Promise<void>> = {
    cwd: (id) => sessionsStore.openFolder(id),
    logDir: (id) => sessionsStore.openLogFolder(id),
  };
  async function openFolder(open: (id: string) => Promise<void>): Promise<void> {
    if (!sid) return;
    try {
      await open(sid);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      toastStore.show(why === 'path does not exist' ? '폴더가 없습니다. 지워졌거나 옮겨졌을 수 있습니다.' : `폴더 열기 실패: ${why}`);
    }
  }

  /** Esc closes it wherever the focus is, and does not reach the terminal
   *  behind (capture phase: xterm's own handler would otherwise see it first,
   *  and an Esc in claude stops its work). */
  function onKey(e: KeyboardEvent): void {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    tabInfoStore.close();
  }

  /** A click on the backdrop closes it, but not when the press began inside
   *  the window: selecting text and letting go outside it is not a click on
   *  the backdrop. A click with no press before it (assistive tools) counts. */
  let downOnBackdrop: boolean | null = null;
  function onBackdropClick(e: MouseEvent): void {
    const began = downOnBackdrop !== false;
    downOnBackdrop = null;
    if (began && e.target === e.currentTarget) tabInfoStore.close();
  }
</script>

<svelte:window onkeydowncapture={onKey} />

<div class="overlay" onmousedown={(e) => { downOnBackdrop = e.target === e.currentTarget; }} onclick={onBackdropClick} role="presentation">
  <div class="modal" bind:this={dialogEl} role="dialog" aria-label={title} tabindex="-1">
    <h3 {title}>{title}</h3>
    {#if error}
      <p class="error">{error}</p>
    {:else if !info}
      <p class="loading">불러오는 중…</p>
    {:else}
      <div class="rows">
        {#each rows as row (row.key)}
          <div class="label">{row.label}</div>
          <div class="value">
            <span class="text" class:none={row.value === '없음' || row.value === CLI_DEFAULT} class:mono={MONO.has(row.key)}>{row.value}</span>
            {#if row.note}<span class="note">{row.note}</span>{/if}
          </div>
          <div class="buttons">
            {#if FOLDERS[row.key]}
              {@const open = FOLDERS[row.key]!}
              <button class="open" onclick={() => void openFolder(open)} aria-label={`${row.label} 열기`} title="탐색기에서 열기">열기</button>
            {/if}
            {#if row.copy !== undefined}
              {@const text = row.copy}
              <button class="copy" onclick={() => void copy(row.label, text)} aria-label={`${row.label} 복사`} title="복사">복사</button>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
    <div class="actions">
      <button class="primary" onclick={() => tabInfoStore.close()}>닫기</button>
    </div>
  </div>
</div>

<style>
  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.65); display: grid; place-items: center; z-index: 50; }
  .modal {
    background: #2a2a2a; color: #ddd; padding: 1.25rem 1.5rem; border-radius: 8px;
    width: min(680px, 94vw); max-height: 88vh; overflow-y: auto;
  }
  .modal:focus { outline: none; }
  h3 { margin: 0 0 0.8rem 0; font-size: 1rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rows { display: grid; grid-template-columns: 8.5rem minmax(0, 1fr) auto; column-gap: 10px; row-gap: 9px; align-items: start; font-size: 0.85rem; }
  .label { color: #999; padding-top: 2px; }
  .value { display: flex; flex-direction: column; gap: 2px; min-width: 0; user-select: text; }
  .text { overflow-wrap: anywhere; line-height: 1.45; }
  .text.mono { font-family: Consolas, 'Cascadia Mono', monospace; font-size: 0.8rem; }
  .text.none { color: #777; }
  .note { font-size: 0.72rem; color: #777; }
  .buttons { display: flex; gap: 4px; justify-content: flex-end; }
  .copy, .open { padding: 1px 8px; font-size: 0.75rem; border: 0; border-radius: 3px; cursor: pointer; background: #3a3a3a; color: #ccc; }
  .copy:hover, .open:hover { background: #4080ff; color: white; }
  .loading { color: #999; margin: 0.4rem 0; }
  .error { color: #e0a040; margin: 0.4rem 0; }
  .actions { margin-top: 1rem; display: flex; justify-content: flex-end; }
  .actions button { padding: 0.4rem 0.9rem; border: 0; border-radius: 4px; cursor: pointer; background: #3a3a3a; color: #ddd; }
  .actions button.primary { background: #4080ff; color: white; }
</style>
