<script lang="ts">
  import { onMount } from 'svelte';
  import { usageStore, USAGE_TOOLS } from '../stores/usageStore.svelte';
  import { TOOL_COLORS, TOOL_LABELS } from '../constants';
  import { agoText, pctText, resetText, usageTone, usageView } from '../usageFormat';

  /**
   * 사용량 — account and plan limits of claude / codex / agy, under the
   * title bar button (same spot and look as 실행 중인 세션). Asks when it
   * opens; the daemon keeps a reading 5 minutes (usageService).
   */
  let { onClose }: { onClose: () => void } = $props();

  let panelEl: HTMLDivElement | undefined = $state();
  /** Ticks the "N분 뒤 초기화" / "N분 전" wording while open. */
  let now = $state(Date.now());

  onMount(() => {
    usageStore.load(false);
    const timer = setInterval(() => { now = Date.now(); }, 30_000);
    return () => clearInterval(timer);
  });

  function refresh(): void {
    now = Date.now();
    usageStore.load(true);
  }

  function onWindowKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape' && !e.defaultPrevented) onClose();
  }

  function onWindowClick(e: MouseEvent): void {
    if (panelEl && e.target instanceof Node && panelEl.contains(e.target)) return;
    onClose();
  }
</script>

<svelte:window onkeydown={onWindowKeydown} onclick={onWindowClick} />

<div class="panel" bind:this={panelEl} role="dialog" aria-label="사용량">
  <header>
    <h3>사용량</h3>
    <button
      class="ghost" onclick={refresh} disabled={usageStore.anyLoading}
      title="지금 다시 조회합니다(15초 안에 다시 누르면 직전 값)"
    >새로고침</button>
    <button class="ghost close" onclick={onClose} aria-label="닫기">×</button>
  </header>

  <div class="cards">
    {#each USAGE_TOOLS as tool (tool)}
      {@const r = usageStore.reports[tool]}
      {@const busy = !!usageStore.loading[tool]}
      {@const view = usageView(r, usageStore.lastGood[tool], usageStore.failed[tool], now)}
      {@const s = view.shown}
      {@const head = s ?? r}
      <section class="card" class:quiet={!s && view.notice?.tone === 'quiet'}>
        <div class="head">
          <span class="dot" style:background={TOOL_COLORS[tool]}></span>
          <span class="tool">{TOOL_LABELS[tool]}</span>
          {#if head?.plan}<span class="plan">{head.plan}</span>{/if}
          <span class="account" title={head?.account ?? ''}>{head?.account ?? ''}</span>
          <span class="when">{busy ? '조회 중…' : r ? agoText(r.fetchedAt, now) : ''}</span>
        </div>

        {#if view.notice}
          <p class="msg" class:warn={view.notice.tone === 'warn'}>{view.notice.text}</p>
        {:else if !r}
          <p class="msg">조회 중…</p>
        {/if}
        {#if s}
          {#if s.windows.length === 0}<p class="msg">표시할 한도가 없습니다.</p>{/if}
          {#each s.windows as w (w.id)}
            {@const tone = usageTone(w.usedPct)}
            {@const full = (w.usedPct ?? 0) >= 100}
            {@const reset = resetText(w.resetsAt, now)}
            <div class="win">
              <div class="line">
                <span class="label">{w.label}</span>
                <span class="pct {tone}">{pctText(w.usedPct)}</span>
              </div>
              <div class="bar"><span class="fill {tone}" style:width={`${Math.min(100, Math.max(0, w.usedPct ?? 0))}%`}></span></div>
              {#if reset || full}
                <div class="sub">
                  {#if reset}<span class="reset">{reset}</span>{/if}
                  {#if full}<span class="full">한도에 도달</span>{/if}
                </div>
              {/if}
            </div>
          {/each}
          {#each s.notes as note, i (i)}<p class="note">{note}</p>{/each}
        {/if}
      </section>
    {/each}
  </div>

  <p class="hint">
    CLI의 로그인 정보는 읽기만 하고, 이 창을 열 때만 조회합니다(같은 값은 5분 동안 다시 묻지 않음).
    agy는 조회할 때 agy를 잠깐 실행합니다.
  </p>
</div>

<style>
  .panel {
    position: fixed; top: 36px; right: 8px; z-index: 45;
    width: 420px; max-width: calc(100vw - 16px); max-height: calc(100vh - 52px);
    display: flex; flex-direction: column;
    background: #252526; color: #ddd; border: 1px solid #3c3c3c; border-radius: 6px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
    font-size: 0.82rem;
  }
  header { display: flex; align-items: center; gap: 6px; padding: 8px 10px 6px 12px; border-bottom: 1px solid #333; }
  h3 { margin: 0; flex: 1; font-size: 0.9rem; font-weight: 600; }
  button.ghost {
    background: transparent; border: 1px solid #3c3c3c; color: #bbb; border-radius: 4px;
    padding: 2px 8px; cursor: pointer; font-size: 0.78rem;
  }
  button.ghost:hover:not(:disabled) { background: #2f2f2f; color: #fff; }
  button.ghost:disabled { opacity: 0.5; cursor: default; }
  button.close { border: 0; font-size: 1rem; padding: 0 6px; }

  .cards { overflow-y: auto; flex: 1; min-height: 0; padding: 4px 0; }
  .card { padding: 8px 12px 9px; border-bottom: 1px solid #2f2f2f; }
  .card:last-child { border-bottom: 0; }
  .card.quiet { opacity: 0.7; }
  .head { display: flex; align-items: baseline; gap: 7px; min-width: 0; margin-bottom: 4px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; flex: none; align-self: center; }
  .tool { font-weight: 600; flex: none; }
  .plan {
    flex: none; font-size: 0.7rem; color: #9cc3ff; border: 1px solid #34507a; border-radius: 3px;
    padding: 0 4px; line-height: 1.4;
  }
  .account { flex: 1; min-width: 0; color: #999; font-size: 0.76rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .when { flex: none; color: #777; font-size: 0.72rem; }

  .msg { margin: 2px 0 0; color: #999; font-size: 0.78rem; line-height: 1.5; }
  .msg.warn { color: #f0c060; }
  .note { margin: 4px 0 0; color: #aaa; font-size: 0.76rem; }

  .win { margin-top: 6px; }
  .line { display: flex; align-items: baseline; gap: 8px; }
  .label { flex: 1; min-width: 0; color: #ccc; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pct { flex: none; font-variant-numeric: tabular-nums; font-weight: 600; }
  .bar { height: 5px; background: #333; border-radius: 3px; overflow: hidden; margin-top: 3px; }
  .fill { display: block; height: 100%; background: #4f9d69; }
  .sub { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 10px; margin-top: 3px; font-size: 0.72rem; color: #888; }
  .pct.warn { color: #e0b050; }
  .full, .pct.danger { color: #ff8a80; }
  .fill.warn { background: #d9a43a; }
  .fill.danger { background: #d9534f; }
  .fill.none { background: transparent; }

  .hint { margin: 0; padding: 7px 12px 9px; border-top: 1px solid #333; color: #888; font-size: 0.72rem; line-height: 1.5; }
</style>
