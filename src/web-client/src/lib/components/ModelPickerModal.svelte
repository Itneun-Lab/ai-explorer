<script lang="ts">
  import { onMount } from 'svelte';
  import { HttpClient } from '../api/httpClient';
  import type { ModelList } from '../api/types';
  import { TOOL_LABELS } from '../constants';
  import { recentModels, rememberModel } from '../modelRecent';
  import { FIXED_EFFORTS, isValidModel, takesEffort, type TabModel } from '../../../../shared/tabModel';

  /**
   * 모델 고르기 창 — one window for the 새 탭 menu (`mode` 'new') and the tab
   * menu's 이 CLI 기본모델 변경… ('change'). The CLI's own default comes first, then
   * the models picked last, then what the daemon lists (it keeps the list
   * for a while; 새로 고침 reads it again). A name that is in no list can be
   * typed and used as it is when it passes isValidModel. The list is only a
   * convenience: while it loads or when it failed, the recents and typing
   * work. A choice is applied with 적용 (or Enter in the search field).
   */
  let { tool, current, mode, running = true, onApply, onClose }: {
    /** claude, codex, agy or opencode. */
    tool: string;
    /** What the tab has now (new tab: nothing, i.e. the CLI's defaults). */
    current: TabModel;
    mode: 'new' | 'change';
    /** mode 'change': the tab's CLI is running (applying restarts it). A tab
     *  with no process only has the choice saved for its next start. */
    running?: boolean | undefined;
    onApply: (tm: TabModel) => void;
    onClose: () => void;
  } = $props();

  const client = new HttpClient();
  const toolName = (TOOL_LABELS as Record<string, string>)[tool] ?? tool;
  /** Read once, when the window opens. */
  const recents = recentModels(tool);

  let list = $state<ModelList | null>(null);
  /** The request itself failed (the list still holds what came before). */
  let requestError = $state<string | null>(null);
  let loading = $state(true);
  let query = $state('');
  let pickedModel = $state<string | null>(current.model);
  let pickedEffort = $state<string | null>(current.effort);
  let searchEl: HTMLInputElement | undefined = $state(undefined);

  /** Only the answer to the latest request is kept (a slow earlier one must
   *  not overwrite a 새로 고침). */
  let latest = 0;
  async function load(refresh: boolean): Promise<void> {
    const mine = ++latest;
    loading = true;
    try {
      const r = await client.listModels(tool, refresh);
      if (mine !== latest) return;
      list = r;
      requestError = null;
    } catch (err) {
      if (mine !== latest) return;
      requestError = `모델 목록을 불러오지 못했습니다: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      if (mine === latest) loading = false;
    }
  }
  onMount(() => { void load(false); });
  $effect(() => { searchEl?.focus(); });

  const errorLine = $derived(requestError ?? list?.error ?? null);
  const listed = $derived(list?.models ?? []);
  const known = $derived(new Set([...recents, ...listed.map((m) => m.id)]));

  // ─── Search: every word must be in the id or the label ────────────────
  const typed = $derived(query.trim());
  const terms = $derived(typed.toLowerCase().split(/\s+/).filter(Boolean));
  const matches = (id: string, label: string): boolean => {
    const hay = `${id}\n${label}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  };
  const labelOf = (id: string): string => listed.find((m) => m.id === id)?.label ?? '';
  const shownRecents = $derived(recents.filter((id) => matches(id, labelOf(id))));
  const shownList = $derived(listed.filter((m) => !recents.includes(m.id) && matches(m.id, m.label)));
  /** The tab's model when no list has it: still shown, and selected. */
  const stray = $derived(pickedModel !== null && !known.has(pickedModel) ? pickedModel : null);
  /** The typed text, to be used as it is: it is in no list and is a name the app accepts. */
  const customOffer = $derived(typed !== '' && !known.has(typed) && typed !== pickedModel && isValidModel(typed) ? typed : null);
  const customBad = $derived(typed !== '' && !isValidModel(typed) && shownRecents.length === 0 && shownList.length === 0);

  // ─── Effort ───────────────────────────────────────────────────────────
  /** The levels to offer for `model`: codex's depend on the model; claude and
   *  agy have fixed ones while the list is not there; opencode has none. */
  function effortsFor(model: string | null): readonly string[] {
    if (!takesEffort(tool)) return [];
    const byModel = tool === 'codex' && model ? list?.effortsByModel?.[model] : undefined;
    if (byModel) return byModel;
    const listedLevels = list?.efforts ?? [];
    if (listedLevels.length > 0) return listedLevels;
    if (list && !list.error) return []; // the daemon has none to offer: no row
    return tool === 'claude' || tool === 'agy' ? FIXED_EFFORTS[tool] : [];
  }
  const effortOptions = $derived(effortsFor(pickedModel));
  /** A level the model does not support falls back to 기본. */
  function effortOf(model: string | null): string | null {
    if (!takesEffort(tool)) return null;
    const options = effortsFor(model);
    if (options.length === 0) return pickedEffort; // no row to show it: keep what the tab has
    return pickedEffort !== null && options.includes(pickedEffort) ? pickedEffort : null;
  }
  const shownEffort = $derived(effortOf(pickedModel));

  // ─── Apply ────────────────────────────────────────────────────────────
  function apply(model: string | null = pickedModel): void {
    const tm: TabModel = { model, effort: effortOf(model) };
    if (tm.model) rememberModel(tool, tm.model);
    onApply(tm);
  }

  function onSearchKey(e: KeyboardEvent): void {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    if (typed === '') { apply(); return; }
    // What the search shows: the name typed in full if it is there, else the
    // first one shown (최근 first). Only when nothing matches is the typed
    // text itself used, if it is a name the app accepts.
    if (known.has(typed)) { apply(typed); return; }
    const first = shownRecents[0] ?? shownList[0]?.id;
    if (first) { apply(first); return; }
    if (isValidModel(typed)) apply(typed);
  }

  /** Esc closes it wherever the focus is, and reaches nothing behind (the
   *  terminal, the 새 탭 menu): capture phase, as 정보 보기 does. Not while an
   *  IME composition is being cancelled by it. */
  function onWindowKey(e: KeyboardEvent): void {
    if (e.key !== 'Escape' || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  }

  /** A click on the backdrop closes it, but not when the press began inside
   *  the window (selecting text and letting go outside is not a click on it). */
  let downOnBackdrop: boolean | null = null;
  function onBackdropClick(e: MouseEvent): void {
    // The click ends here: the 새 탭 menu this may sit in closes on a click anywhere else.
    e.stopPropagation();
    const began = downOnBackdrop !== false;
    downOnBackdrop = null;
    if (began && e.target === e.currentTarget) onClose();
  }

  const title = `모델 선택 — ${toolName}`;
</script>

<svelte:window onkeydowncapture={onWindowKey} />

<div class="overlay" onmousedown={(e) => { downOnBackdrop = e.target === e.currentTarget; }} onclick={onBackdropClick} role="presentation">
  <!-- Keys stay in the window: the terminal behind must not see them. -->
  <div class="modal" role="dialog" aria-label={title} tabindex="-1" onkeydown={(e) => e.stopPropagation()}>
    <h3 {title}>{title}</h3>

    <input
      bind:this={searchEl}
      bind:value={query}
      onkeydown={onSearchKey}
      class="search"
      placeholder="모델 검색 — 목록에 없으면 이름을 입력하고 Enter"
      aria-label="모델 검색"
      spellcheck="false"
      autocomplete="off"
    />

    <div class="list" role="listbox" aria-label="모델">
      <button class="row" class:picked={pickedModel === null} role="option" aria-selected={pickedModel === null}
              onclick={() => (pickedModel = null)}>
        <span class="mark" aria-hidden="true">{pickedModel === null ? '●' : ''}</span>
        <span class="name">기본 (CLI 설정을 따름)</span>
      </button>

      {#if stray}
        <button class="row picked" role="option" aria-selected="true" onclick={() => (pickedModel = stray)}>
          <span class="mark" aria-hidden="true">●</span>
          <span class="name">{stray}</span>
          <span class="label">지금 값</span>
        </button>
      {/if}

      {#if customOffer}
        <button class="row custom" role="option" aria-selected="false" onclick={() => (pickedModel = customOffer)}>
          <span class="mark" aria-hidden="true"></span>
          <span class="name">‘{customOffer}’ 그대로 쓰기</span>
        </button>
      {/if}
      {#if customBad}
        <div class="hint bad">‘{typed}’은(는) 모델 이름으로 쓸 수 없습니다. 영문·숫자로 시작하고 영문·숫자와 . _ - / : @ [ ] 만 쓸 수 있습니다(128자 이하).</div>
      {/if}

      {#if shownRecents.length > 0}
        <div class="group">최근</div>
        {#each shownRecents as id (id)}
          {@const label = labelOf(id)}
          <button class="row" class:picked={pickedModel === id} role="option" aria-selected={pickedModel === id}
                  onclick={() => (pickedModel = id)}>
            <span class="mark" aria-hidden="true">{pickedModel === id ? '●' : ''}</span>
            <span class="name">{id}</span>
            {#if label && label !== id}<span class="label">{label}</span>{/if}
          </button>
        {/each}
      {/if}

      {#if shownList.length > 0}
        <div class="group">목록</div>
        {#each shownList as m (m.id)}
          <button class="row" class:picked={pickedModel === m.id} role="option" aria-selected={pickedModel === m.id}
                  onclick={() => (pickedModel = m.id)}>
            <span class="mark" aria-hidden="true">{pickedModel === m.id ? '●' : ''}</span>
            <span class="name">{m.id}</span>
            {#if m.label && m.label !== m.id}<span class="label">{m.label}</span>{/if}
          </button>
        {/each}
      {/if}

      {#if loading}
        <div class="hint">목록을 불러오는 중… (지금도 이름을 입력하거나 최근 항목을 고를 수 있습니다)</div>
      {/if}
    </div>

    {#if errorLine}
      <div class="error-line" role="alert">
        <span class="text">{errorLine}</span>
        <button class="refresh" onclick={() => void load(true)} disabled={loading}>새로 고침</button>
      </div>
    {:else if !loading}
      <div class="refresh-line"><button class="refresh" onclick={() => void load(true)}>새로 고침</button></div>
    {/if}

    {#if effortOptions.length > 0}
      <div class="effort" role="group" aria-label="effort">
        <span class="effort-label">강도(effort)</span>
        <button class="chip" class:on={shownEffort === null} aria-pressed={shownEffort === null}
                onclick={() => (pickedEffort = null)}>기본</button>
        {#each effortOptions as e (e)}
          <button class="chip" class:on={shownEffort === e} aria-pressed={shownEffort === e}
                  onclick={() => (pickedEffort = e)}>{e}</button>
        {/each}
      </div>
    {/if}

    {#if tool === 'agy'}
      <p class="note">agy는 모델 이름에 강도가 들어 있습니다. 강도를 따로 고르면 그 값을 함께 넘기고, 둘이 다르면 CLI가 정합니다.</p>
    {/if}
    {#if mode === 'change'}
      <p class="note change">
        {#if !running}이 탭은 지금 실행 중이 아닙니다. 값만 저장하고 다음에 열 때 적용합니다.
        {:else if tool === 'opencode'}적용하면 새 대화로 시작합니다.
        {:else}적용하면 대화를 이어서 탭을 다시 시작합니다.{/if}
      </p>
    {/if}

    <div class="actions">
      <button class="primary" onclick={() => apply()}>적용</button>
      <button onclick={onClose}>취소</button>
    </div>
  </div>
</div>

<style>
  /* Above the 새 탭 menu (60), whose window this can open from. */
  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.65); display: grid; place-items: center; z-index: 80; }
  .modal {
    background: #2a2a2a; color: #ddd; padding: 1.25rem 1.5rem; border-radius: 8px;
    width: min(520px, 92vw); max-height: 88vh; display: flex; flex-direction: column;
  }
  .modal:focus { outline: none; }
  h3 { margin: 0 0 0.7rem 0; font-size: 1rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .search {
    width: 100%; box-sizing: border-box; padding: 0.45rem 0.6rem; flex-shrink: 0;
    background: #1e1e1e; border: 1px solid #444; color: #ddd; border-radius: 4px; font-size: 0.88rem;
  }
  .search:focus { outline: none; border-color: #4080ff; }
  .list {
    margin-top: 0.5rem; overflow-y: auto; min-height: 90px; max-height: 38vh;
    border: 1px solid #3a3a3a; border-radius: 4px; background: #242424; padding: 3px;
  }
  .row {
    display: flex; align-items: baseline; gap: 8px; width: 100%; box-sizing: border-box;
    padding: 5px 8px; border: 0; border-radius: 3px; background: transparent; color: #ddd;
    cursor: pointer; text-align: left; font-size: 0.85rem;
  }
  .row:hover { background: #353535; }
  .row.picked { background: rgba(64, 128, 255, 0.18); color: #fff; }
  .row.custom .name { color: #4ea0ff; }
  .mark { width: 0.9em; flex-shrink: 0; color: #4080ff; font-size: 0.7rem; text-align: center; }
  .name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .label { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #888; font-size: 0.75rem; }
  .group { padding: 6px 8px 2px; font-size: 0.7rem; color: #777; }
  .hint { padding: 6px 8px; font-size: 0.75rem; color: #888; }
  .hint.bad { color: #e0a040; }
  .error-line {
    display: flex; align-items: center; gap: 8px; margin-top: 0.5rem; padding: 5px 8px;
    border-radius: 4px; background: rgba(74, 46, 21, 0.45); color: #ffa067; font-size: 0.78rem;
  }
  .error-line .text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .refresh-line { margin-top: 0.4rem; display: flex; justify-content: flex-end; }
  .refresh {
    flex-shrink: 0; padding: 2px 9px; border: 0; border-radius: 3px; cursor: pointer;
    background: #3a3a3a; color: #ccc; font-size: 0.75rem;
  }
  .refresh:hover:not(:disabled) { background: #4a4a4a; color: #fff; }
  .refresh:disabled { opacity: 0.5; cursor: default; }
  .effort { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-top: 0.7rem; }
  .effort-label { font-size: 0.78rem; color: #999; margin-right: 4px; }
  .chip {
    padding: 2px 9px; border: 1px solid #444; border-radius: 10px; background: transparent;
    color: #bbb; cursor: pointer; font-size: 0.78rem;
  }
  .chip:hover { background: #353535; color: #fff; }
  .chip.on { background: #4080ff; border-color: #4080ff; color: #fff; }
  .note { margin: 0.6rem 0 0 0; font-size: 0.75rem; color: #999; line-height: 1.45; }
  .note.change { color: #8fb3e8; }
  .actions { margin-top: 0.9rem; display: flex; gap: 8px; justify-content: flex-end; flex-shrink: 0; }
  .actions button { padding: 0.4rem 0.9rem; border: 0; border-radius: 4px; cursor: pointer; background: #3a3a3a; color: #ddd; }
  .actions button.primary { background: #4080ff; color: white; }
</style>
