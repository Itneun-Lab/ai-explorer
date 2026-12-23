<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { HttpClient, HttpError } from '../api/httpClient';
  import type { AgentRulesDoc, AgentRulesFileInfo, AgentRulesTool } from '../api/types';
  import { TOOL_COLORS, TOOL_LABELS, isHiddenTool, isRetiredTool } from '../constants';
  import { presetsFor, presetBlock, presetState, withPreset, type RulesPreset } from '../rulesPreset';
  import { toastStore } from '../stores/toastStore.svelte';

  /**
   * Settings › 공통 지침: read and edit each CLI's global instruction file —
   * the one every project gets (~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, …).
   * Saving writes the file right away, separately from the dialog's 적용
   * button. Drafts survive switching CLI / file; `dirty` lets Settings ask
   * before closing with unsaved text. `dialogOpen` is true while the 추천
   * 지침 preview is up: it handles Escape itself, so Settings stays open.
   */
  let { dirty = $bindable(false), dialogOpen = $bindable(false) }:
    { dirty?: boolean; dialogOpen?: boolean } = $props();

  const client = new HttpClient();
  const TOOLS: readonly AgentRulesTool[] = ['claude', 'codex', 'agy'];

  const ABOUT: Record<AgentRulesTool, string> = {
    claude: 'Claude Code가 모든 프로젝트에서 읽는 사용자 지침입니다.',
    codex: 'Codex가 모든 프로젝트에서 읽는 전역 지침입니다. AGENTS.override.md가 있으면 그 파일이 대신 적용됩니다.',
    agy: 'Antigravity가 모든 작업 공간에 적용하는 전역 규칙입니다. GEMINI.md는 Gemini CLI와 같이 쓰는 파일입니다.',
  };

  type Entry = { doc: AgentRulesDoc; draft: string; conflict?: boolean; error?: string };

  let tool = $state<AgentRulesTool>('claude');
  let files = $state<Record<AgentRulesTool, AgentRulesFileInfo[]> | null>(null);
  let backupDir = $state('');
  let listError = $state('');
  let selected = $state<Record<AgentRulesTool, string>>({ claude: 'main', codex: 'main', agy: 'main' });
  let docs = $state<Record<string, Entry>>({});
  let loadError = $state<Record<string, string>>({});
  let busy = $state(false);

  const keyOf = (t: AgentRulesTool, id: string): string => `${t}:${id}`;
  const isDirty = (e: Entry | undefined): boolean => !!e && e.doc.editable && e.draft !== (e.doc.content ?? '');

  const id = $derived(selected[tool]);
  const key = $derived(keyOf(tool, id));
  const cur = $derived(docs[key]);
  const rows = $derived(files?.[tool] ?? []);
  const row = $derived(rows.find((r) => r.id === id));
  const curDirty = $derived(isDirty(cur));
  /** A hidden CLI keeps its tab while it has its own instruction files
   *  (not a retired one: an AI-only install has no such CLI at all). */
  const hasOwnFiles = (t: AgentRulesTool): boolean =>
    (files?.[t] ?? []).some((r) => r.exists);
  const toolDirty = (t: AgentRulesTool): boolean =>
    Object.entries(docs).some(([k, e]) => k.startsWith(`${t}:`) && isDirty(e));

  $effect(() => { dirty = Object.values(docs).some(isDirty); });

  function fileLabel(r: AgentRulesFileInfo): string {
    const name = r.path.split(/[\\/]/).pop() ?? r.path;
    if (r.id === 'config-gemini' || r.id === 'config-agents') return `config/${name}`;
    return name;
  }

  function stateText(r: AgentRulesFileInfo): string {
    if (!r.exists) return '없음';
    if (r.shadowedBy) {
      const by = rows.find((x) => x.id === r.shadowedBy);
      return `적용 안 됨 · ${by ? fileLabel(by) : '다른 파일'} 우선`;
    }
    return r.active ? '적용 중' : '적용 안 됨';
  }

  function fmtTime(ms: number | null): string {
    if (ms === null) return '';
    const d = new Date(ms);
    const p = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function fmtSize(n: number | null): string {
    if (n === null) return '';
    return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;
  }
  const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

  async function refreshList(): Promise<void> {
    try {
      const r = await client.listAgentRules();
      files = r.tools;
      backupDir = r.backupDir;
      listError = '';
      // A secondary file that disappeared falls back to the main one.
      for (const t of TOOLS) {
        if (!files[t].some((r) => r.id === selected[t])) selected[t] = 'main';
      }
    } catch (err) {
      listError = errMsg(err);
    }
  }

  /** Read the file into its entry. Unless `force` (다시 불러오기), an entry
   *  that has a draft by the time the reply arrives is left alone — typing
   *  during a background reload must not be overwritten. */
  async function load(t: AgentRulesTool, fid: string, force = false): Promise<void> {
    const k = keyOf(t, fid);
    try {
      const doc = await client.readAgentRules(t, fid);
      if (!force && isDirty(docs[k])) return;
      docs[k] = { doc, draft: doc.content ?? '' };
      delete loadError[k];
    } catch (err) {
      loadError[k] = errMsg(err);
    }
  }

  onMount(() => { void refreshList(); });

  // Read the selected file whenever it is shown, unless it has a draft —
  // an outside editor may have changed it, so a cached copy may be stale.
  // Only the selection is tracked; reading `docs` here would loop on the load's own write.
  $effect(() => {
    const t = tool;
    const fid = id;
    untrack(() => {
      if (!isDirty(docs[keyOf(t, fid)])) void load(t, fid);
    });
  });

  // Back from an outside editor: pick up its changes unless there is a draft.
  function onWindowFocus(): void {
    void refreshList();
    if (cur && !isDirty(cur)) void load(tool, id);
  }

  async function save(): Promise<void> {
    if (busy || !cur || !curDirty) return;
    const t = tool;
    const fid = id;
    const k = key;
    const draft = cur.draft;
    busy = true;
    try {
      const doc = await client.saveAgentRules(t, fid, draft, cur.doc.hash);
      docs[k] = { doc, draft: doc.content ?? draft };
      toastStore.show('저장했습니다. 새로 여는 탭부터 적용됩니다.');
      void refreshList();
    } catch (err) {
      const e = docs[k];
      if (!e) return;
      if (err instanceof HttpError && err.status === 409) e.conflict = true;
      else e.error = errMsg(err);
    } finally {
      busy = false;
    }
  }

  /** Conflict: keep my text and write it over the outside change. */
  async function overwrite(): Promise<void> {
    if (busy || !cur) return;
    const t = tool;
    const fid = id;
    const k = key;
    const draft = cur.draft;
    busy = true;
    try {
      const fresh = await client.readAgentRules(t, fid);
      if (!fresh.editable && fresh.exists) {
        docs[k] = { doc: fresh, draft: fresh.content ?? '' };
        return;
      }
      const doc = await client.saveAgentRules(t, fid, draft, fresh.hash);
      docs[k] = { doc, draft: doc.content ?? draft };
      toastStore.show('내 내용으로 덮어썼습니다. 이전 내용은 백업에 남아 있습니다.');
      void refreshList();
    } catch (err) {
      const e = docs[k];
      if (e) e.error = errMsg(err);
    } finally {
      busy = false;
    }
  }

  async function reload(): Promise<void> {
    await load(tool, id, true);
    void refreshList();
  }

  function discard(): void {
    if (cur) { cur.draft = cur.doc.content ?? ''; delete cur.error; }
  }

  // ─── 추천 지침: read the whole set first, then put it in the editor ───
  /** The set shown in the preview; null = closed. */
  let preview = $state<RulesPreset | null>(null);
  let downOutside = false;
  $effect(() => { dialogOpen = preview !== null; });

  /** The sets for the CLI shown: the common text plus that CLI's section. */
  const presets = $derived(presetsFor(tool));

  function openPresets(): void {
    preview = presets[0] ?? null;
  }

  /** 넣기: into the editor only — saving stays the user's step. */
  function insertPreset(p: RulesPreset): void {
    if (!cur || !cur.doc.editable) return;
    const state = presetState(cur.draft, p);
    if (state === 'same') return;
    cur.draft = withPreset(cur.draft, p);
    preview = null;
    toastStore.show(state === 'old'
      ? `예전 ${p.name}을 새 내용으로 바꿨습니다. 확인한 뒤 저장하세요.`
      : `${p.name}을 맨 아래에 넣었습니다. 확인한 뒤 저장하세요.`);
  }

  function onPreviewKeydown(e: KeyboardEvent): void {
    // Only the preview closes: Settings skips Escape events marked handled.
    if (preview && e.key === 'Escape') {
      e.preventDefault();
      preview = null;
    }
  }

  async function openBackups(): Promise<void> {
    try {
      await client.openAgentRulesBackups();
    } catch (err) {
      toastStore.show(errMsg(err));
    }
  }

  async function open(mode: 'file' | 'folder'): Promise<void> {
    try {
      await client.openAgentRules(tool, id, mode);
    } catch (err) {
      toastStore.show(errMsg(err));
    }
  }

  function onEditorKeydown(e: KeyboardEvent): void {
    // Esc while typing with unsaved text only leaves the editor: closing
    // would pop the discard confirm, whose Enter = "버리고 닫기" — one stray
    // Esc followed by a new line would throw the draft away. Settings skips
    // Escape events marked defaultPrevented.
    if (e.key === 'Escape' && curDirty) {
      e.preventDefault();
      (e.currentTarget as HTMLTextAreaElement).blur();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void save();
    }
  }

  const REASON_TEXT: Record<NonNullable<AgentRulesDoc['reason']>, string> = {
    'too-large': '파일이 커서(512KB 초과) 여기서는 편집할 수 없습니다. 편집기로 열어 고치세요.',
    'not-utf8': 'UTF-8이 아닌 인코딩이라 여기서 저장하면 글자가 깨질 수 있습니다. 편집기로 열어 고치세요.',
    'not-file': '일반 파일이 아니라 열 수 없습니다.',
  };
</script>

<svelte:window onfocus={onWindowFocus} onkeydown={onPreviewKeydown} />

<div class="rules">
  <section class="head">
    <h4>공통 지침 <span class="tag">새 탭부터</span></h4>
    <p class="desc">CLI마다 모든 프로젝트에 공통으로 적용되는 지침 파일입니다. 저장하면 바로 파일에 기록되며 아래 '적용' 버튼과는 별개입니다.</p>
  </section>

  <div class="tabs" role="tablist" aria-label="CLI 선택">
    {#each TOOLS.filter((t) => !isRetiredTool(t) && (!isHiddenTool(t) || hasOwnFiles(t) || t === tool || toolDirty(t))) as t (t)}
      <button
        class="tab"
        class:active={tool === t}
        role="tab"
        aria-selected={tool === t}
        style:--tc={TOOL_COLORS[t]}
        onclick={() => (tool = t)}
      >
        <span class="dot"></span>
        {TOOL_LABELS[t]}
        {#if toolDirty(t)}<span class="unsaved" title="저장하지 않은 변경">●</span>{/if}
      </button>
    {/each}
  </div>

  <div class="card" role="tabpanel" style:--tc={TOOL_COLORS[tool]}>
    <p class="about">{ABOUT[tool]}</p>

    {#if listError}
      <p class="err">목록을 읽지 못했습니다: {listError}</p>
    {/if}

    {#if rows.length > 1}
      <div class="files" role="radiogroup" aria-label="지침 파일">
        {#each rows as r (r.id)}
          <button
            class="file"
            class:sel={r.id === id}
            role="radio"
            aria-checked={r.id === id}
            onclick={() => (selected[tool] = r.id)}
          >
            <span class="fname">{fileLabel(r)}</span>
            <span class="fstate" class:on={r.active} class:off={!!r.shadowedBy}>{stateText(r)}</span>
            {#if isDirty(docs[keyOf(tool, r.id)])}<span class="unsaved">●</span>{/if}
          </button>
        {/each}
      </div>
    {/if}

    {#if loadError[key]}
      <p class="err">파일을 읽지 못했습니다: {loadError[key]}
        <button class="link" onclick={reload}>다시 시도</button></p>
    {:else if !cur}
      <p class="muted">불러오는 중…</p>
    {:else}
      <div class="meta">
        <code class="path" title={cur.doc.path}>{cur.doc.path}</code>
        {#if cur.doc.exists}
          <span class="info">{fmtSize(cur.doc.size)} · {fmtTime(cur.doc.mtimeMs)}</span>
        {:else}
          <span class="info">파일 없음</span>
        {/if}
        <button onclick={() => open('file')} disabled={!cur.doc.exists} title="기본 편집기로 엽니다">편집기로 열기</button>
        <button onclick={() => open('folder')} title="탐색기에서 위치를 보여줍니다">폴더 보기</button>
      </div>

      {#if row?.shadowedBy === 'override'}
        <p class="warn">⚠ AGENTS.override.md가 있어 지금은 이 파일이 적용되지 않습니다.</p>
      {/if}

      {#if cur.conflict}
        <div class="conflict">
          <span>이 파일이 바깥에서 바뀌어 저장하지 않았습니다.</span>
          <button onclick={reload} disabled={busy}>다시 불러오기 (내 변경 버림)</button>
          <button class="danger" onclick={overwrite} disabled={busy}>내 내용으로 덮어쓰기</button>
        </div>
      {/if}
      {#if cur.error}
        <p class="err">{cur.error}</p>
      {/if}

      {#if cur.doc.editable}
        <textarea
          class="editor"
          bind:value={cur.draft}
          onkeydown={onEditorKeydown}
          spellcheck="false"
          placeholder={cur.doc.exists ? '' : '아직 파일이 없습니다. 내용을 입력하고 저장하면 새로 만듭니다.'}
          aria-label={`${TOOL_LABELS[tool]} 공통 지침`}
        ></textarea>
        <div class="actions">
          <button
            class="preset"
            onclick={openPresets}
            disabled={busy}
            title="미리 만들어 둔 지침을 읽어 보고 편집기에 넣습니다 (저장은 따로)"
          >추천 지침…</button>
          {#if curDirty}<span class="dirty-text">저장하지 않은 변경</span>{/if}
          <button onclick={discard} disabled={busy || !curDirty}>변경 취소</button>
          <button class="primary" onclick={save} disabled={busy || !curDirty} title="Ctrl+S">
            {busy ? '저장 중…' : cur.doc.exists ? '저장' : '새로 만들기'}
          </button>
        </div>
        <p class="hint">
          실행 중인 탭에는 다시 시작해야 반영됩니다. 저장 전 내용은
          {#if backupDir}<button class="link" onclick={openBackups} title={backupDir}>백업 폴더</button>{:else}백업 폴더{/if}에
          최근 20개까지 남습니다.
        </p>
      {:else if cur.doc.reason}
        <p class="warn">{REASON_TEXT[cur.doc.reason]}</p>
      {/if}
    {/if}
  </div>
</div>

{#if preview && cur}
  {@const p = preview}
  {@const state = presetState(cur.draft, p)}
  <!-- Closes on a click that starts and ends outside: selecting text in the
       preview and letting go outside it is no close. -->
  <div
    class="pv-overlay"
    onmousedown={(e) => (downOutside = e.target === e.currentTarget)}
    onclick={(e) => { if (downOutside && e.target === e.currentTarget) preview = null; }}
    role="presentation"
  >
    <div class="pv" role="dialog" aria-modal="true" aria-label="추천 지침">
      <h3>추천 지침</h3>
      {#if presets.length > 1}
        <div class="pv-list" role="tablist" aria-label="추천 지침 목록">
          {#each presets as q (q.id)}
            <button role="tab" aria-selected={q.id === p.id} class:sel={q.id === p.id} onclick={() => (preview = q)}>{q.name}</button>
          {/each}
        </div>
      {/if}
      <p class="pv-name"><strong>{p.name}</strong><span>{p.summary}</span></p>
      <pre class="pv-text">{presetBlock(p)}</pre>
      <p class="pv-hint">
        {#if state === 'old'}
          {TOOL_LABELS[tool]} 지침({cur.doc.path.split(/[\\/]/).pop()})에 있는 예전 {p.name}을 지우고 이 내용으로 바꿉니다.
        {:else}
          {TOOL_LABELS[tool]} 지침({cur.doc.path.split(/[\\/]/).pop()}) 편집기 맨 아래에 이 내용을 넣습니다.
        {/if}
        넣은 뒤 고칠 수 있고, 저장을 눌러야 파일에 기록됩니다.
      </p>
      <div class="pv-actions">
        {#if state === 'same'}<span class="pv-already">이미 편집기에 들어 있습니다</span>{/if}
        <button class="primary" disabled={state === 'same' || busy} onclick={() => insertPreset(p)}>
          {state === 'old' ? '새 내용으로 바꾸기' : '편집기에 넣기'}
        </button>
        <button onclick={() => (preview = null)}>닫기</button>
      </div>
    </div>
  </div>
{/if}

<style>
  .rules { display: flex; flex-direction: column; min-height: 100%; }
  .head { padding: 0.85rem 0 0; }
  h4 {
    display: flex; align-items: center; gap: 0.5rem;
    margin: 0 0 0.3rem 0; font-size: 0.84rem; font-weight: 600; color: #e0e0e0;
  }
  .desc { margin: 0 0 0.2rem 0; font-size: 0.78rem; color: #8e8e8e; line-height: 1.45; }
  .tag {
    flex-shrink: 0; font-size: 0.66rem; font-weight: 500; color: #8fb3d9;
    border: 1px solid #34506b; border-radius: 3px; padding: 0 5px; line-height: 1.5;
  }

  .tabs { display: flex; flex-wrap: wrap; gap: 2px; border-bottom: 1px solid #3a3a3a; margin: 0.5rem 0 0; }
  .tab {
    display: inline-flex; align-items: center; gap: 6px;
    background: transparent; border: none; border-bottom: 2px solid transparent;
    margin-bottom: -1px; padding: 6px 11px; color: #999; cursor: pointer;
    font-size: 0.78rem; border-radius: 4px 4px 0 0;
  }
  .tab:hover { color: #ddd; background: #262626; }
  .tab .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--tc); flex-shrink: 0; }
  .tab.active { color: var(--tc); border-bottom-color: var(--tc); background: #262626; font-weight: 600; }
  .unsaved { color: #f0b25a; font-size: 0.7rem; }

  .card {
    flex: 1; display: flex; flex-direction: column; gap: 0.45rem;
    border-left: 3px solid var(--tc); padding: 0.8rem 0 0 0.9rem; min-height: 0;
  }
  .about { margin: 0; font-size: 0.78rem; color: #9a9a9a; line-height: 1.45; }

  .files { display: flex; flex-wrap: wrap; gap: 6px; }
  .file {
    display: inline-flex; align-items: center; gap: 7px;
    background: #262626; border: 1px solid #3a3a3a; border-radius: 4px;
    padding: 3px 9px; color: #bbb; cursor: pointer; font-size: 0.76rem;
  }
  .file:hover { border-color: #555; }
  .file.sel { border-color: var(--tc); color: #e6e6e6; background: #2c2c2c; }
  .fname { font-family: Consolas, 'Cascadia Mono', monospace; font-size: 0.74rem; }
  .fstate { font-size: 0.7rem; color: #888; }
  .fstate.on { color: #81c784; }
  .fstate.off { color: #d49a4a; }

  .meta { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .path {
    flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    font-family: Consolas, 'Cascadia Mono', monospace; font-size: 0.74rem; color: #aaa;
  }
  .info { flex-shrink: 0; font-size: 0.72rem; color: #808080; }

  .meta button, .actions button, .conflict button {
    flex-shrink: 0; background: #333; color: #ddd; border: 1px solid #444;
    border-radius: 4px; font-size: 0.76rem; padding: 3px 10px; cursor: pointer;
  }
  .meta button:hover:not(:disabled), .actions button:hover:not(:disabled),
  .conflict button:hover:not(:disabled) { background: #3d3d3d; }
  button:disabled { opacity: 0.5; cursor: default; }
  .actions button.primary { background: #4080ff; border-color: #4080ff; color: #fff; padding: 4px 16px; }
  .actions button.primary:hover:not(:disabled) { background: #3070ee; }
  .conflict button.danger { border-color: #a04040; color: #ff9a9a; }
  button.link {
    background: none; border: 0; color: #6aa6ff; padding: 0 4px;
    text-decoration: underline; cursor: pointer; font-size: inherit;
  }

  .editor {
    flex: 1; min-height: 220px; resize: vertical;
    background: #161616; color: #e0e0e0; border: 1px solid #3a3a3a; border-radius: 4px;
    /* Malgun Gothic before the generic family: Hangul otherwise falls back
       to a fixed-width Korean face with wide gaps between syllables. */
    padding: 0.55rem 0.65rem; font-family: Consolas, 'Cascadia Mono', 'D2Coding', 'Malgun Gothic', monospace;
    font-size: 0.8rem; line-height: 1.5; tab-size: 2;
  }
  .editor:focus { outline: none; border-color: #4080ff; }
  .editor::placeholder { color: #6a6a6a; }

  .actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
  .actions button.preset { margin-right: auto; }
  .dirty-text { font-size: 0.74rem; color: #f0b25a; }

  .warn {
    margin: 0; padding: 0.4rem 0.6rem; border: 1px solid #7a5a1e; background: #3a2f1a;
    color: #f0d090; border-radius: 4px; font-size: 0.76rem; line-height: 1.45;
  }
  .conflict {
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
    padding: 0.45rem 0.6rem; border: 1px solid #8a3a3a; background: #3a1f1f;
    color: #ffc0c0; border-radius: 4px; font-size: 0.78rem;
  }
  .conflict span { flex: 1 1 auto; }
  .err { margin: 0; font-size: 0.78rem; color: #ff8a8a; }
  .muted { margin: 0; font-size: 0.78rem; color: #888; }
  .hint { margin: 0 0 0.2rem; font-size: 0.74rem; color: #7c7c7c; line-height: 1.45; }
  .hint button.link { padding: 0 1px; }

  .pv-overlay {
    position: fixed; inset: 0; background: rgba(0, 0, 0, 0.65);
    display: grid; place-items: center; z-index: 50;
  }
  .pv {
    display: flex; flex-direction: column; gap: 0.6rem;
    width: min(680px, calc(100vw - 48px)); max-height: calc(100vh - 64px);
    background: #2a2a2a; color: #ddd; padding: 1.2rem 1.3rem; border-radius: 8px;
  }
  .pv h3 { margin: 0; font-size: 0.95rem; }
  .pv-list { display: flex; flex-wrap: wrap; gap: 6px; }
  .pv-list button {
    background: #333; color: #bbb; border: 1px solid #444; border-radius: 4px;
    font-size: 0.76rem; padding: 3px 10px; cursor: pointer;
  }
  .pv-list button.sel { border-color: #4080ff; color: #fff; }
  .pv-name { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.6rem; margin: 0; font-size: 0.82rem; }
  .pv-name span { color: #9a9a9a; font-size: 0.76rem; }
  .pv-text {
    flex: 1 1 auto; min-height: 120px; overflow: auto; margin: 0;
    background: #161616; color: #e0e0e0; border: 1px solid #3a3a3a; border-radius: 4px;
    padding: 0.55rem 0.65rem; white-space: pre-wrap; word-break: break-word;
    font-family: Consolas, 'Cascadia Mono', 'D2Coding', 'Malgun Gothic', monospace;
    font-size: 0.78rem; line-height: 1.5; user-select: text;
  }
  .pv-hint { margin: 0; font-size: 0.76rem; color: #9a9a9a; line-height: 1.45; }
  .pv-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
  .pv-already { margin-right: auto; font-size: 0.76rem; color: #81c784; }
  .pv-actions button {
    padding: 0.35rem 0.9rem; border: 0; border-radius: 4px; cursor: pointer;
    background: #3a3a3a; color: #ddd; font-size: 0.8rem;
  }
  .pv-actions button.primary { background: #4080ff; color: #fff; }
</style>
