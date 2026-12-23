<script lang="ts">
  import { onMount } from 'svelte';
  import { HttpClient, HttpError } from '../api/httpClient';
  import type { SkillActionResult, SkillGroupCliStatus, SkillLegacyFolder, SkillsSnapshot, SkillTool } from '../api/types';
  import { TOOL_COLORS, TOOL_LABELS } from '../constants';
  import { toastStore } from '../stores/toastStore.svelte';

  /**
   * Settings › 스킬: install the skills that ship with the app as one group
   * (`ai-explorer`) into each CLI, adapted to that CLI — the CLIs show them
   * as `ai-explorer:cross-check`. Every button writes right away (separately
   * from the dialog's 적용 button). Replacing a folder the user made,
   * overwriting files they edited, clearing the skills' old single folders
   * and removing ask first; whatever is replaced or removed is copied to the
   * backup folder. `dialogOpen` lets Settings leave Escape to that dialog.
   */
  let { dialogOpen = $bindable(false) }: { dialogOpen?: boolean } = $props();

  const client = new HttpClient();
  const TOOLS: readonly SkillTool[] = ['claude', 'codex', 'agy'];

  let snap = $state<SkillsSnapshot | null>(null);
  let loadError = $state('');
  let busy = $state<string | null>(null);
  /** Old folders the last apply could not move (shown until the next action). */
  let warnings = $state<string[]>([]);
  // A list request still on its way is dropped once a newer one, or an
  // action's answer, has come in: buttons never act on an older state.
  let loadSeq = 0;
  let loading = $state(false);
  const locked = $derived(busy !== null || loading);

  type Pending = {
    kind: 'apply' | 'remove' | 'opencode';
    tool: SkillTool | null;
    stateHash: string;
    title: string;
    lines: string[];
    items: string[];
    confirmLabel: string;
  };
  let pending = $state<Pending | null>(null);
  $effect(() => { dialogOpen = pending !== null; });

  async function load(refresh = false): Promise<void> {
    const seq = ++loadSeq;
    loading = true;
    try {
      const fresh = await client.listSkills(refresh);
      if (seq !== loadSeq) return;
      snap = fresh;
      loadError = '';
    } catch (err) {
      if (seq === loadSeq) loadError = err instanceof Error ? err.message : String(err);
    } finally {
      if (seq === loadSeq) loading = false;
    }
  }
  /** An action's answer carries the newest state: older list requests lose. */
  function takeSnapshot(next: SkillsSnapshot): void {
    loadSeq++;
    loading = false;
    snap = next;
    loadError = '';
  }
  onMount(() => { void load(); });

  const KIND: Record<'changed' | 'deleted' | 'added', string> = { changed: '고침', deleted: '지움', added: '더함' };
  const short = (dir: string): string => dir.replace(/\\/g, '/');
  const cleanable = (c: SkillGroupCliStatus): SkillLegacyFolder[] => c.legacy.filter((l) => !l.blocked);
  const legacyLine = (l: SkillLegacyFolder): string => `${short(l.dir)} (${l.kind === 'app' ? '이전 버전이 설치함' : '직접 만든 스킬'})`;

  function stateText(c: SkillGroupCliStatus): string {
    if (c.state === 'absent') return c.cliInstalled ? '미적용' : 'CLI 없음';
    if (c.state === 'foreign') return c.linked ? '링크된 같은 이름 폴더' : '직접 만든 같은 이름 폴더';
    const parts = [`적용됨 v${c.installedVersion ?? '?'}`];
    if (c.linked) parts.push('링크 포함');
    else if (c.incomplete) parts.push('끝까지 확인 못 함');
    else if (c.modifiedFiles.length) parts.push(`고친 파일 ${c.modifiedFiles.length}개`);
    if (c.updateAvailable) parts.push('업데이트 있음');
    return parts.join(' · ');
  }

  function noteTexts(c: SkillGroupCliStatus): string[] {
    const out: string[] = [];
    if (c.linked) out.push('링크(정션)로 연결된 폴더가 있어 앱이 바꾸거나 지우지 않습니다. 필요하면 직접 정리하세요.');
    else if (c.incomplete) out.push('폴더를 끝까지 확인하지 못해(파일이 아주 많거나 읽지 못한 항목이 있음) 앱이 바꾸거나 지우지 않습니다.');
    if (c.notes.includes('unsafe-path')) {
      out.push('스킬 폴더 경로에 $ ` " 문자가 있어 스킬 안의 명령이 깨질 수 있으므로 앱이 설치하지 않습니다.');
    }
    const n = cleanable(c).length;
    if (n) out.push(`같은 이름의 이전 스킬 ${n}개가 묶음과 함께 반응합니다. 적용하면 백업한 뒤 치웁니다.`);
    const blocked = c.legacy.filter((l) => l.blocked);
    if (blocked.length) {
      out.push(`링크로 연결됐거나 끝까지 읽지 못한 이전 스킬은 그대로 둡니다(직접 정리): ${blocked.map((l) => short(l.dir)).join(', ')}`);
    }
    return out;
  }

  function after(r: SkillActionResult): void {
    takeSnapshot(r);
    warnings = r.warnings;
    if (r.warnings.length) toastStore.show(`이전 스킬 ${r.warnings.length}개는 치우지 못했습니다. 아래 안내를 확인하세요.`, 6000);
  }

  async function run(p: Pending): Promise<void> {
    busy = p.tool ?? 'opencode';
    warnings = [];
    try {
      if (p.kind === 'opencode') {
        after(await client.cleanupOpencodeSkills(p.stateHash));
        toastStore.show('이전 버전이 OpenCode에 설치한 스킬을 정리했습니다. 지운 폴더는 백업 폴더에 있습니다.');
        return;
      }
      const tool = p.tool!;
      const r = await client.skillAction(p.kind, tool, p.stateHash);
      after(r);
      if (p.kind === 'remove') {
        toastStore.show(`${TOOL_LABELS[tool]}에서 스킬 묶음을 해제했습니다. 지운 폴더는 백업 폴더에 있습니다.`);
      } else if (r.changed) {
        toastStore.show(`${TOOL_LABELS[tool]}에 스킬 묶음을 적용했습니다. 새로 여는 탭부터 쓸 수 있습니다.${r.backup ? ' 이전 폴더는 백업했습니다.' : ''}`);
      } else {
        toastStore.show('이미 최신 상태입니다.');
      }
    } catch (err) {
      if (err instanceof HttpError && err.status === 409 && err.body) {
        try {
          takeSnapshot(JSON.parse(err.body) as SkillsSnapshot);
        } catch { void load(); }
        toastStore.show('그 사이 스킬 폴더가 바뀌어 다시 읽었습니다. 상태를 확인하고 다시 눌러 주세요.');
      } else {
        toastStore.show(err instanceof Error ? err.message : String(err));
        void load();
      }
    } finally {
      busy = null;
    }
  }

  /** Ask first when the user's own content would be replaced or removed. */
  function request(kind: 'apply' | 'remove', tool: SkillTool, c: SkillGroupCliStatus): void {
    const files = c.modifiedFiles.slice(0, 12).map((m) => `${m.path} (${KIND[m.kind]})`);
    if (c.modifiedFiles.length > 12) files.push(`… 외 ${c.modifiedFiles.length - 12}개`);
    const where = short(c.dir);
    const base = { kind, tool, stateHash: c.stateHash };
    if (kind === 'remove') {
      const lines = [`${TOOL_LABELS[tool]}의 ${where} 폴더를 지웁니다. 지우기 전에 백업 폴더로 복사합니다.`];
      if (files.length) lines.push('아래 파일은 설치 뒤 바뀌었습니다. 백업에는 바뀐 내용 그대로 남습니다.');
      pending = { ...base, title: '스킬 묶음 해제', lines, items: files, confirmLabel: '해제' };
      return;
    }
    const lines: string[] = [];
    const items: string[] = [];
    if (c.state === 'foreign') {
      lines.push(`${where}에 앱이 설치하지 않은 같은 이름의 폴더가 있습니다. 백업 폴더로 복사한 뒤 앱의 스킬 묶음으로 바꿉니다.`);
    } else if (c.state === 'installed' && c.modifiedFiles.length) {
      lines.push('아래 파일은 설치 뒤 바뀌었습니다. 폴더를 백업한 뒤 앱의 내용으로 바꿉니다.');
      items.push(...files);
    }
    const old = cleanable(c);
    if (old.length) {
      lines.push(`같은 이름의 이전 스킬 ${old.length}개는 묶음과 함께 반응하므로 백업 폴더로 복사한 뒤 치웁니다. 직접 만든 스킬의 백업은 지우지 않고 남깁니다.`);
      items.push(...old.map(legacyLine));
    }
    if (!lines.length) { void run({ ...base, title: '', lines: [], items: [], confirmLabel: '' }); return; }
    const title = c.state === 'foreign' ? '같은 이름 폴더 교체'
      : c.state === 'absent' ? '스킬 묶음 적용'
      : c.updateAvailable ? '스킬 묶음 업데이트'
      : c.modifiedFiles.length ? '스킬 묶음 원래대로' : '이전 스킬 치우기';
    pending = { ...base, title, lines, items, confirmLabel: '백업하고 진행' };
  }

  function requestOpencode(): void {
    const oc = snap?.opencodeLegacy;
    if (!oc) return;
    pending = {
      kind: 'opencode', tool: null, stateHash: oc.stateHash,
      title: 'OpenCode의 이전 스킬 정리',
      lines: ['이전 버전이 OpenCode에 설치한 스킬을 백업 폴더로 복사한 뒤 지웁니다. 직접 만든 OpenCode 스킬은 건드리지 않습니다.'],
      items: oc.folders.filter((l) => !l.blocked).map((l) => short(l.dir)),
      confirmLabel: '백업하고 정리',
    };
  }

  function confirmPending(): void {
    const p = pending;
    pending = null;
    if (p) void run(p);
  }

  function onKey(e: KeyboardEvent): void {
    if (!pending || e.key !== 'Escape') return;
    e.preventDefault();
    pending = null;
  }

  async function openFolder(tool: SkillTool): Promise<void> {
    try { await client.openSkillFolder(tool); } catch (err) {
      toastStore.show(err instanceof Error ? err.message : String(err));
    }
  }
  async function openBackups(): Promise<void> {
    try { await client.openSkillsBackups(); } catch (err) {
      toastStore.show(err instanceof Error ? err.message : String(err));
    }
  }
</script>

<svelte:window onkeydown={onKey} />

<div class="skills">
  <section class="head">
    <h4>스킬 <span class="tag">새 탭부터</span></h4>
    <p class="desc">
      앱에 포함된 스킬을 한 묶음으로 CLI마다 설치합니다. CLI에서는 <code>ai-explorer:cross-check</code>처럼 묶음 이름이 붙어 보이고,
      각 CLI에 맞춘 내용(도구 이름·권한 안내)으로 씁니다. 누르기 전에는 아무것도 바꾸지 않습니다.
    </p>
    <div class="toolbar">
      <button onclick={() => load(true)} disabled={locked} title="CLI 설치 여부와 폴더 상태를 다시 확인합니다">다시 확인</button>
    </div>
  </section>

  {#if loadError}<p class="err">목록을 읽지 못했습니다: {loadError}</p>{/if}
  {#if snap?.error}<p class="err">{snap.error}</p>{/if}
  {#each warnings as w}<p class="err">치우지 못한 이전 스킬: {w}</p>{/each}

  {#if snap?.group && snap.clis}
    {@const g = snap.group}
    {@const clis = snap.clis}
    <div class="card">
      <div class="card-head">
        <span class="title">{g.title}</span>
        <span class="ver">v{g.version}</span>
      </div>
      <p class="about">{g.description}</p>
      <ul class="skill-list">
        {#each g.skills as s (s.name)}
          <li><span class="sname">{g.name}:{s.name}</span> — {s.description}</li>
        {/each}
      </ul>
      {#if g.error}<p class="err">앱에 포함된 스킬에 문제가 있어 적용할 수 없습니다: {g.error}</p>{/if}

      {#each TOOLS as t (t)}
        {@const c = clis[t]}
        {@const blocked = !c.cliInstalled || !!g.error || c.notes.includes('unsafe-path')}
        {@const fresh = c.state === 'installed' && !c.updateAvailable && !c.modifiedFiles.length}
        <div class="row" style:--tc={TOOL_COLORS[t]}>
          <span class="cli"><span class="dot"></span>{TOOL_LABELS[t]}</span>
          <span class="state" class:ok={fresh && !c.linked && !c.incomplete && !cleanable(c).length}
            class:warn={c.state === 'foreign' || c.updateAvailable || c.modifiedFiles.length > 0 || c.linked || c.incomplete || cleanable(c).length > 0}
            class:off={c.state === 'absent' && !c.cliInstalled}
            title={short(c.dir)}>{busy === t ? '처리 중…' : stateText(c)}</span>
          <span class="actions">
            {#if !c.linked && !c.incomplete}
              {#if c.state === 'absent'}
                <button class="primary" onclick={() => request('apply', t, c)} disabled={locked || blocked}
                  title={c.cliInstalled ? '' : `${TOOL_LABELS[t]}가 설치되어 있지 않습니다`}>적용</button>
              {:else if c.state === 'foreign'}
                <button class="warn" onclick={() => request('apply', t, c)} disabled={locked || blocked}>교체</button>
              {:else}
                {#if c.updateAvailable}
                  <button class="primary" onclick={() => request('apply', t, c)} disabled={locked || blocked}>업데이트</button>
                {:else if c.modifiedFiles.length}
                  <button onclick={() => request('apply', t, c)} disabled={locked || blocked}
                    title="고친 파일을 앱의 내용으로 되돌립니다">원래대로</button>
                {:else if cleanable(c).length}
                  <button class="warn" onclick={() => request('apply', t, c)} disabled={locked || blocked}>이전 스킬 치우기</button>
                {/if}
                <button onclick={() => request('remove', t, c)} disabled={locked}>해제</button>
              {/if}
            {/if}
            {#if c.state !== 'absent'}
              <button onclick={() => openFolder(t)} title={short(c.dir)}>폴더</button>
            {/if}
          </span>
        </div>
        {#each noteTexts(c) as n}<p class="note">{n}</p>{/each}
      {/each}

      {#if snap.opencodeLegacy}
        {@const oc = snap.opencodeLegacy}
        <div class="row" style:--tc={TOOL_COLORS.opencode}>
          <span class="cli"><span class="dot"></span>{TOOL_LABELS.opencode}</span>
          <span class="state warn">{busy === 'opencode' ? '처리 중…' : `지원 안 함 · 이전 버전이 설치한 스킬 ${oc.folders.length}개`}</span>
          <span class="actions">
            <button class="warn" onclick={requestOpencode} disabled={locked || !oc.folders.some((l) => !l.blocked)}>정리</button>
          </span>
        </div>
        <p class="note">OpenCode는 스킬 묶음(이름공간)을 지원하지 않아 더는 설치하지 않습니다. 남은 것은 백업한 뒤 지울 수 있습니다.</p>
      {/if}
    </div>
  {/if}

  {#if snap}
    <p class="hint">
      실행 중인 탭에는 새로 열어야 반영됩니다. 교체·업데이트·해제·정리 전의 폴더는
      <button class="link" onclick={openBackups} title={snap.backupDir}>백업 폴더</button>에 남습니다
      (직접 만들거나 고친 내용은 지우지 않고, 앱 기본 내용은 최근 10개까지).
    </p>
  {/if}
</div>

{#if pending}
  <div class="overlay" onclick={() => (pending = null)} role="presentation">
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <div class="modal" onclick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" tabindex="-1" aria-label={pending.title}>
      <h3>{pending.title}</h3>
      {#each pending.lines as l}<p>{l}</p>{/each}
      {#if pending.items.length}
        <ul class="files">{#each pending.items as f}<li>{f}</li>{/each}</ul>
      {/if}
      <div class="modal-actions">
        <button class="danger" onclick={confirmPending}>{pending.confirmLabel}</button>
        <button onclick={() => (pending = null)}>취소</button>
      </div>
    </div>
  </div>
{/if}

<style>
  .skills { display: flex; flex-direction: column; gap: 0.7rem; padding-bottom: 1rem; }
  .head { padding: 0.85rem 0 0; }
  h4 {
    display: flex; align-items: center; gap: 0.5rem;
    margin: 0 0 0.3rem 0; font-size: 0.84rem; font-weight: 600; color: #e0e0e0;
  }
  .desc { margin: 0 0 0.4rem 0; font-size: 0.78rem; color: #8e8e8e; line-height: 1.5; }
  .desc code { font-family: Consolas, 'Cascadia Mono', monospace; font-size: 0.74rem; color: #bbb; }
  .tag {
    flex-shrink: 0; font-size: 0.66rem; font-weight: 500; color: #8fb3d9;
    border: 1px solid #34506b; border-radius: 3px; padding: 0 5px; line-height: 1.5;
  }
  .toolbar { display: flex; gap: 6px; }

  .card {
    display: flex; flex-direction: column; gap: 0.35rem;
    background: #222; border: 1px solid #333; border-radius: 6px; padding: 0.7rem 0.85rem;
  }
  .card-head { display: flex; align-items: baseline; gap: 8px; }
  .title { font-size: 0.82rem; font-weight: 600; color: #e6e6e6; }
  .ver { font-size: 0.7rem; color: #808080; }
  .about { margin: 0; font-size: 0.76rem; color: #9a9a9a; line-height: 1.45; }
  .skill-list { margin: 0 0 0.35rem 0; padding-left: 1.1rem; font-size: 0.74rem; color: #9a9a9a; line-height: 1.5; }
  .sname { font-family: Consolas, 'Cascadia Mono', monospace; color: #cfcfcf; }

  .row { display: flex; align-items: center; gap: 10px; min-height: 26px; }
  .cli { display: inline-flex; align-items: center; gap: 6px; width: 96px; flex-shrink: 0; font-size: 0.78rem; color: #ccc; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--tc); flex-shrink: 0; }
  .state {
    flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    font-size: 0.74rem; color: #999;
  }
  .state.ok { color: #81c784; }
  .state.warn { color: #f0b25a; }
  .state.off { color: #6f6f6f; }
  .actions { display: flex; gap: 6px; flex-shrink: 0; }
  .note { margin: 0 0 0.1rem 106px; font-size: 0.72rem; color: #b8995a; line-height: 1.4; }

  button {
    flex-shrink: 0; background: #333; color: #ddd; border: 1px solid #444;
    border-radius: 4px; font-size: 0.76rem; padding: 3px 10px; cursor: pointer;
  }
  button:hover:not(:disabled) { background: #3d3d3d; }
  button:disabled { opacity: 0.5; cursor: default; }
  button.primary { background: #2f5fbf; border-color: #3a6fd8; color: #fff; }
  button.primary:hover:not(:disabled) { background: #3a6fd8; }
  button.warn { border-color: #c98a2b; color: #f0b25a; }
  button.link {
    background: none; border: 0; color: #6aa6ff; padding: 0 2px;
    text-decoration: underline; cursor: pointer; font-size: inherit;
  }

  .hint { margin: 0; font-size: 0.76rem; color: #858585; line-height: 1.5; }
  .err { margin: 0; font-size: 0.76rem; color: #ff8a80; }

  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.65); display: grid; place-items: center; z-index: 60; }
  .modal { background: #2a2a2a; color: #ddd; padding: 1.3rem 1.5rem; border-radius: 8px; min-width: 380px; max-width: 620px; }
  .modal h3 { margin: 0 0 0.6rem 0; font-size: 1rem; }
  .modal p { margin: 0 0 0.5rem 0; color: #bbb; font-size: 0.84rem; line-height: 1.5; }
  .files {
    margin: 0 0 0.8rem 0; padding: 0.4rem 0.6rem 0.4rem 1.6rem; max-height: 180px; overflow: auto;
    background: #1e1e1e; border-radius: 4px; font-family: Consolas, 'Cascadia Mono', monospace; font-size: 0.74rem; color: #bbb;
  }
  .modal-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 0.4rem; }
  .modal-actions button { padding: 0.4rem 0.9rem; font-size: 0.82rem; }
  button.danger { background: #8a3a2a; border-color: #a54a36; color: #fff; }
  button.danger:hover:not(:disabled) { background: #a54a36; }
</style>
