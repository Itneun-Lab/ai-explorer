<script lang="ts">
  import { HttpClient } from '../api/httpClient';
  import type { StatusLineInfos, StatusLineState, StatusLineTool } from '../api/types';
  import { toastStore } from '../stores/toastStore.svelte';

  /**
   * Settings › CLI 설정 (claude / codex / agy 카드) › 상태줄 프리셋. Writes
   * the status-line setup straight into this PC's CLI config (independent
   * of the dialog's 저장 button) so another PC gets the same status line in
   * one click. 되돌리기 puts back exactly the status-line settings that were
   * there before the first apply. Replacing a different existing status line
   * takes a second click.
   */
  let { tool }: { tool: StatusLineTool } = $props();

  const client = new HttpClient();
  let infos = $state<StatusLineInfos | null>(null);
  let busy = $state(false);
  let confirming = $state(false);

  const DESC: Record<StatusLineTool, string> = {
    claude: '폴더 · 모델 · ctx% · 5시간% · 7일% (사용량에 따라 초록/노랑/빨강)',
    codex: '모델+추론 · 컨텍스트 · 주간 한도 · 작업 진행 · 실행 상태 · 5시간 한도 (색상)',
    agy: '폴더 · ctx% · Gemini 5시간/7일 · Argon 7일 사용률 (기본 상태줄 위에 표시)',
  };
  const WHERE: Record<StatusLineTool, string> = {
    claude: '~/.claude/settings.json',
    codex: '~/.codex/config.toml',
    agy: '~/.gemini/antigravity-cli/settings.json',
  };
  const STATE_TEXT: Record<StatusLineState, string> = {
    applied: '적용됨',
    other: '다른 상태줄 사용 중',
    none: '미적용',
  };

  let cur = $derived(infos?.[tool] ?? null);

  $effect(() => {
    void tool;
    confirming = false;
    client.getStatusLine().then((s) => { infos = s; }, () => { /* leave unknown */ });
  });

  async function run(action: 'apply' | 'revert'): Promise<void> {
    if (action === 'apply' && cur?.state === 'other' && !confirming) { confirming = true; return; }
    busy = true;
    try {
      infos = await client.statusLine(action, tool);
      toastStore.show(action === 'apply'
        ? '상태줄을 적용했습니다. 새로 여는 탭부터 보입니다.'
        : '원래 상태줄 설정으로 되돌렸습니다. 새로 여는 탭부터 반영됩니다.');
    } catch (err) {
      toastStore.show(err instanceof Error ? err.message : String(err));
    } finally {
      busy = false;
      confirming = false;
    }
  }
</script>

<div class="sl">
  <span class="lbl-inline">상태줄 프리셋</span>
  <div class="row">
    <span class="what">{DESC[tool]}</span>
    {#if cur}<span class="state" class:ok={cur.state === 'applied'}>{STATE_TEXT[cur.state]}</span>{/if}
    <button onclick={() => run('apply')} disabled={busy || cur?.state === 'applied'} class:warn={confirming}>
      {confirming ? '교체 확인' : '적용'}
    </button>
    {#if cur?.revertable}
      <button onclick={() => run('revert')} disabled={busy} title="처음 적용하기 전의 상태줄 설정으로 되돌립니다">되돌리기</button>
    {/if}
  </div>
  {#if confirming}
    <p class="hint">지금 쓰는 상태줄을 교체합니다. <strong>되돌리기</strong>로 원래대로 복구할 수 있습니다.</p>
  {:else}
    <p class="hint"><code>{WHERE[tool]}</code>의 상태줄만 바로 바꿉니다 (아래 적용 버튼과 별개)</p>
  {/if}
</div>

<style>
  .sl { display: flex; flex-direction: column; gap: 0.3rem; margin-top: 0.9rem; }
  .lbl-inline { font-size: 0.8rem; color: #aaa; }
  .row { display: flex; align-items: center; gap: 8px; }
  .what { flex: 1; min-width: 0; font-size: 0.78rem; color: #ccc; }
  .state { flex-shrink: 0; font-size: 0.74rem; color: #999; }
  .state.ok { color: #81c784; }
  button {
    flex-shrink: 0; background: #333; color: #ddd; border: 1px solid #444;
    border-radius: 4px; font-size: 0.78rem; padding: 3px 12px; cursor: pointer;
  }
  button:hover:not(:disabled) { background: #3d3d3d; }
  button:disabled { opacity: 0.55; cursor: default; }
  button.warn { border-color: #c98a2b; color: #f0b25a; }
  .hint { margin: 0; font-size: 0.76rem; color: #858585; line-height: 1.45; }
  code { font-family: Consolas, 'Cascadia Mono', monospace; font-size: 0.74rem; color: #aaa; }
</style>
