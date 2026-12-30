<script lang="ts">
  import { layoutStore, type PaneId } from '../stores/layoutStore.svelte';
  import { sessionsStore } from '../stores/sessionsStore.svelte';
  import { settingsStore } from '../stores/settingsStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { toolVersionsStore } from '../stores/toolVersionsStore.svelte';
  import { leaveStoppedActive } from '../tabActions';
  import { paneDimensionsById } from '../terminal/measure';
  import { TOOL_LABELS, isHiddenTool, isRetiredTool } from '../constants';
  import type { Tool } from '../api/types';
  import { friendlyUpdateError as friendlyUpdateErrorFor } from '../toolUpdateError';
  import ConfirmModal from './ConfirmModal.svelte';
  import ToolInstallModal from './ToolInstallModal.svelte';
  import { toBody } from '../toBody';

  /**
   * Settings → CLI 버전: installed vs latest version per CLI, update and the
   * restart that applies it. The only edit-state field is 시작 시 자동 업데이트
   * (`autoUpdate`), saved with 적용 by Settings. `active` is whether this
   * section is the one shown (the panel stays mounted either way, so an
   * update finished while looking elsewhere still offers its restart);
   * `dialogOpen` lets Settings leave Escape to a dialog opened here.
   */
  let { active, autoUpdate = $bindable(), dialogOpen = $bindable(false) }: {
    active: boolean;
    autoUpdate: boolean;
    dialogOpen?: boolean;
  } = $props();

  let updateError = $state<Record<string, string>>({});
  let confirmUpdateTool = $state<string | null>(null);
  /** 미설치 행의 "설치 안내" — ToolInstallModal(설치 명령 + 공식 문서)을 띄운다. */
  let installGuideTool = $state<Tool | null>(null);
  /** Post-update restart offer: running sessions of the just-updated tool
   *  keep executing the OLD binary until their PTY is respawned. */
  let restartOffer = $state<{ tool: string; count: number } | null>(null);
  $effect(() => { dialogOpen = !!(confirmUpdateTool || installGuideTool || restartOffer); });

  async function checkVersions(): Promise<void> {
    try { await toolVersionsStore.refresh(); }
    catch (err) { toastStore.show(`버전 확인 실패: ${err instanceof Error ? err.message : String(err)}`); }
  }

  function friendlyUpdateError(tool: string, msg: string): string {
    return friendlyUpdateErrorFor(TOOL_LABELS[tool as keyof typeof TOOL_LABELS] ?? tool, msg);
  }

  async function runUpdate(tool: string, force = false): Promise<void> {
    updateError = { ...updateError, [tool]: '' };
    try {
      const version = await toolVersionsStore.update(tool, { force });
      toastStore.show(`${TOOL_LABELS[tool as keyof typeof TOOL_LABELS] ?? tool} ${version ?? ''} 업데이트 완료`);
      const running = sessionsStore.sessions.filter((s) => s.status === 'running' && s.tool === tool);
      if (running.length > 0) restartOffer = { tool, count: running.length };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('sessions-running')) { confirmUpdateTool = tool; return; }
      updateError = { ...updateError, [tool]: friendlyUpdateError(tool, msg) };
    }
  }

  /** 실행 중이면 업데이트 불가능한 CLI(codex: 바이너리가 잠김)를 위한 흐름:
   *  실행 중 세션을 suspend(대화 보존) → npm install → 복원(--continue).
   *  force 강행은 codex를 EBUSY로 실패시키므로, 순서를 뒤집어 확실히 한다. */
  async function performSuspendUpdateRestart(tool: string): Promise<void> {
    const label = TOOL_LABELS[tool as keyof typeof TOOL_LABELS] ?? tool;
    const saved = sessionsStore.sessions
      .filter((s) => s.status === 'running' && s.tool === tool)
      .map((s) => ({
        id: s.id,
        paneId: s.paneId,
        wasActive: !!s.paneId && layoutStore.getActive(s.paneId as PaneId) === s.id,
      }));
    updateError = { ...updateError, [tool]: '' };
    try {
      // 1. 종료(suspend) — orphan으로 남겨 대화를 보존한다.
      for (const s of saved) {
        try { await sessionsStore.suspend(s.id, true); } catch { /* 이미 종료됐을 수 있음 */ }
      }
      // 2. 업데이트 — 이제 바이너리가 잠기지 않아 성공한다.
      const version = await toolVersionsStore.update(tool, { force: true });
      // 3. 복원 — 새 버전으로 재시작하며 --continue/resume --last로 대화를 잇는다.
      let restored = 0;
      for (const s of saved) {
        try {
          const dims = paneDimensionsById(s.paneId ?? '');
          const newId = await sessionsStore.acceptRestore(s.id, dims, { yoloMode: settingsStore.yoloMode });
          if (s.wasActive && s.paneId) layoutStore.setActive(s.paneId as PaneId, newId);
          restored++;
        } catch { /* 실패한 탭은 세션 닫힘으로 남아 다시 열 수 있음 */ }
      }
      toastStore.show(`${label} ${version ?? ''} 업데이트 완료 · 탭 ${restored}개 재시작`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      updateError = { ...updateError, [tool]: friendlyUpdateError(tool, msg) };
      toastStore.show(`${label} 업데이트 실패 — 닫은 탭은 "세션 닫힘"으로 남아 있고, 다시 열 수 있습니다`);
    }
  }

  /** Restart every running session of `tool` so the freshly-installed
   *  version takes over. Reuses the per-session restart API — resume
   *  directives (claude --continue, codex resume --last) carry each
   *  conversation across the respawn. Sequential on purpose: N is small and
   *  parallel PTY respawns would race the pane-resize handshake. */
  async function performRestartAll(tool: string): Promise<void> {
    const targets = sessionsStore.sessions.filter((s) => s.status === 'running' && s.tool === tool);
    let ok = 0;
    let failed = 0;
    for (const s of targets) {
      try {
        const dims = paneDimensionsById(s.paneId ?? '');
        const newId = await sessionsStore.restart(s.id, dims, { yoloMode: settingsStore.yoloMode });
        // The new sid takes over the old tab's pane slot.
        if (s.paneId && layoutStore.getActive(s.paneId as PaneId) === s.id) {
          layoutStore.setActive(s.paneId as PaneId, newId);
        }
        ok++;
      } catch {
        failed++;
        // The old tab stays as a faded placeholder; don't leave it showing blank.
        await sessionsStore.refresh().catch(() => { /* next sessions-changed refreshes */ });
        if (s.paneId) leaveStoppedActive(s.paneId as PaneId, s.id);
      }
    }
    const label = TOOL_LABELS[tool as keyof typeof TOOL_LABELS] ?? tool;
    toastStore.show(failed === 0
      ? `${label} 탭 ${ok}개를 새 버전으로 재시작했습니다`
      : `${label} 재시작: 성공 ${ok} · 실패 ${failed} — 실패한 탭은 '탭 다시 시작'으로 다시 시작해 주세요`);
  }

  $effect(() => {
    if (active && !toolVersionsStore.loaded) {
      void toolVersionsStore.load().catch(() => { /* panel shows empty rows */ });
    }
  });
</script>

{#if active}
  <section>
    <div class="cli-head">
      <h4>CLI 버전</h4>
      <button class="browse" onclick={checkVersions} disabled={toolVersionsStore.checking}>
        {toolVersionsStore.checking ? '확인 중…' : '다시 확인'}
      </button>
    </div>
    <p class="desc">설치된 버전과 최신 버전 비교 · npm으로 설치한 CLI만 앱이 업데이트합니다</p>
    <label class="toggle-label">
      <span class="toggle-track" class:on={autoUpdate}>
        <input
          class="sr-only"
          type="checkbox"
          checked={autoUpdate}
          onchange={(e) => (autoUpdate = (e.target as HTMLInputElement).checked)}
        />
        <span class="toggle-thumb"></span>
      </span>
      <span class="toggle-text">시작 시 자동 업데이트</span>
    </label>
    <p class="hint">앱을 시작할 때 탭을 열기 전에 업데이트합니다. PC 전체에 설치된 CLI라 터미널에서 쓰는 CLI도 함께 바뀝니다.</p>
    <div class="cli-rows">
      {#each toolVersionsStore.versions.filter((x) => x.tool !== 'opencode' && !isRetiredTool(x.tool) && (!isHiddenTool(x.tool) || x.current !== null)) as v (v.tool)}
        <div class="cli-row">
          <span class="cli-name">{TOOL_LABELS[v.tool] ?? v.tool}</span>
          <span class="cli-ver" title={v.path ?? ''}>
            {#if v.current === null}
              <span class="cli-muted">미설치</span>
            {:else if v.managed === 'other'}
              {v.current}
              <span class="cli-muted" title={`${v.path ?? ''}\nnpm이 아닌 설치 프로그램으로 설치되어 CLI가 스스로 업데이트합니다. 앱은 업데이트하지 않습니다.`}>(자체 업데이트)</span>
            {:else if v.updateAvailable && v.managed === 'npm'}
              {v.current} → <strong>{v.latest}</strong>
            {:else if v.updateAvailable}
              {v.current} <span class="cli-muted" title="실행 파일 위치를 확인하지 못해 앱에서 업데이트하지 않습니다">(최신 {v.latest} · 설치 위치 확인 불가)</span>
            {:else if v.latest === null}
              {v.current} <span class="cli-muted">(확인 불가)</span>
            {:else}
              {v.current} <span class="cli-muted">(최신)</span>
            {/if}
          </span>
          {#if v.updateAvailable && v.managed === 'npm'}
            {#if toolVersionsStore.updating === v.tool}
              <span class="cli-updating">업데이트 중…</span>
            {:else}
              <button
                class="cli-update-btn"
                disabled={toolVersionsStore.updating !== null}
                onclick={() => runUpdate(v.tool)}
              >업데이트</button>
            {/if}
          {:else if v.current === null}
            <button class="cli-guide-btn" onclick={() => (installGuideTool = v.tool)}>설치 안내</button>
          {/if}
        </div>
        {#if updateError[v.tool]}
          <p class="error">{updateError[v.tool]}</p>
        {/if}
      {/each}
      {#if toolVersionsStore.versions.length === 0}
        <p class="desc-faint">{toolVersionsStore.checking ? '버전 확인 중…' : '버전 정보를 불러오지 못했습니다. "다시 확인"을 눌러주세요.'}</p>
      {/if}
    </div>
  </section>
{/if}

<!-- Dialogs go to <body>: inside Settings' overlay (z-index 40) they would sit
     under the 세션 닫기 제안 card (44), as they didn't before the split. -->
<div class="dialog-host">
<div {@attach toBody}>
{#if confirmUpdateTool}
  <ConfirmModal
    title="CLI 업데이트"
    message={`실행 중인 ${TOOL_LABELS[confirmUpdateTool as keyof typeof TOOL_LABELS] ?? confirmUpdateTool} 세션 ${sessionsStore.sessions.filter((s) => s.status === 'running' && s.tool === confirmUpdateTool).length}개를 잠시 종료하고 업데이트한 뒤 자동으로 다시 시작합니다. (이전 대화는 가능한 경우 이어집니다)`}
    confirmLabel="종료 후 업데이트"
    cancelLabel="취소"
    onConfirm={() => { const t = confirmUpdateTool!; confirmUpdateTool = null; void performSuspendUpdateRestart(t); }}
    onCancel={() => (confirmUpdateTool = null)}
  />
{/if}

{#if installGuideTool}
  <ToolInstallModal
    tool={installGuideTool}
    onClose={() => {
      installGuideTool = null;
      // 모달의 "설치 확인"은 availability만 갱신하므로 버전 행도 다시 읽는다.
      void checkVersions();
    }}
  />
{/if}

{#if restartOffer}
  <ConfirmModal
    title="새 버전 적용"
    message={`${TOOL_LABELS[restartOffer.tool as keyof typeof TOOL_LABELS] ?? restartOffer.tool} 탭 ${restartOffer.count}개가 아직 이전 버전으로 실행 중입니다. 지금 재시작해 새 버전을 적용할까요? (이전 대화는 가능한 경우 이어집니다)`}
    confirmLabel="모두 재시작"
    cancelLabel="나중에"
    onConfirm={async () => { const t = restartOffer!.tool; restartOffer = null; await performRestartAll(t); }}
    onCancel={() => (restartOffer = null)}
  />
{/if}
</div>
</div>

<style>
  .dialog-host { display: none; }
  h4 {
    display: flex; align-items: center; gap: 0.5rem;
    margin: 0 0 0.3rem 0; font-size: 0.84rem; font-weight: 600; color: #e0e0e0;
  }
  .desc { margin: 0 0 0.55rem 0; font-size: 0.78rem; color: #8e8e8e; line-height: 1.45; }
  .desc-faint { margin: 0 0 0.5rem 0; font-size: 0.76rem; color: #858585; line-height: 1.5; }
  section { padding: 0.85rem 0; border-top: 1px solid #2a2a2a; }
  section:first-of-type { border-top: 0; }
  .hint { margin: 0.2rem 0 0.75rem 2.8rem; font-size: 0.76rem; color: #858585; line-height: 1.45; }
  .hint:last-child { margin-bottom: 0; }
  .error { color: #ff6060; font-size: 0.75rem; margin: 4px 0; }
  .browse {
    flex-shrink: 0; padding: 0.3rem 0.6rem;
    background: #2a2a2a; color: #bbb; border: 1px solid #444;
    border-radius: 4px; cursor: pointer; font-size: 0.78rem; white-space: nowrap;
  }
  .browse:hover { background: #333; color: #ddd; }

  /* ─── Toggle ────────────────────────────────────────────────────────── */
  .toggle-label {
    display: flex; align-items: center; gap: 0.55rem; cursor: pointer; user-select: none;
  }
  .toggle-track {
    position: relative; display: inline-block;
    width: 36px; height: 20px; flex-shrink: 0;
    background: #444; border-radius: 10px;
    transition: background 0.2s;
  }
  .toggle-track.on { background: #4080ff; }
  .toggle-thumb {
    position: absolute; top: 2px; left: 2px;
    width: 16px; height: 16px; background: #fff;
    border-radius: 50%; transition: left 0.2s;
    pointer-events: none;
  }
  .toggle-track.on .toggle-thumb { left: 18px; }
  .sr-only {
    position: absolute; width: 1px; height: 1px;
    padding: 0; margin: -1px; overflow: hidden;
    clip: rect(0,0,0,0); white-space: nowrap; border: 0;
  }
  .toggle-text { font-size: 0.84rem; color: #ddd; }

  /* ─── CLI version rows ──────────────────────────────────────────────── */
  .cli-head { display: flex; align-items: center; justify-content: space-between; }
  .cli-rows { display: flex; flex-direction: column; gap: 4px; margin-top: 4px; }
  .cli-row {
    display: flex; align-items: center; gap: 10px;
    background: #232323; border: 1px solid #3a3a3a; border-radius: 4px;
    padding: 7px 10px;
  }
  .cli-name { width: 90px; font-size: 0.82rem; color: #ddd; font-weight: 600; }
  .cli-ver { flex: 1; font-size: 0.8rem; color: #bbb; font-family: 'Cascadia Code','Consolas',monospace; }
  .cli-ver strong { color: #4ea0ff; }
  .cli-muted { color: #777; }
  .cli-updating { font-size: 0.78rem; color: #d4a820; }
  .cli-update-btn {
    padding: 0.3rem 0.7rem; background: #4080ff; color: white;
    border: 0; border-radius: 4px; cursor: pointer; font-size: 0.78rem;
  }
  .cli-update-btn:hover:not(:disabled) { background: #3070ee; }
  .cli-update-btn:disabled { opacity: 0.5; cursor: default; }
  .cli-guide-btn {
    padding: 0.3rem 0.7rem; background: transparent; color: #bbb;
    border: 1px solid #444; border-radius: 4px; cursor: pointer; font-size: 0.78rem;
  }
  .cli-guide-btn:hover { background: #353535; color: #ddd; }
</style>
