<script lang="ts">
  import { workStateStore } from '../stores/workStateStore.svelte';
  import { backgroundStore } from '../stores/backgroundStore.svelte';
  import { backgroundTitle, unfinishedMark } from '../backgroundText';

  /** A tab's work mark: a small spinner while a claude/codex tab works, then
   *  ✓ (끝남) or ! (확인 필요) until the tab is looked at. After that, a still
   *  teal ring while the CLI rests but something it started runs on (a dev
   *  server, a background shell or agent, agy's long command). A claude stop
   *  that left work running gets the ring at once, and ✓ when that is over. */
  let { sid, color = '#4080ff' }: { sid: string; color?: string } = $props();
  const mark = $derived(workStateStore.mark(sid));
  const bg = $derived(mark === null ? backgroundStore.get(sid) ?? unfinishedMark(workStateStore.get(sid)) : null);
</script>

{#if mark === 'working'}
  <span class="wm spin" style:--wm-color={color} title="작업 중" aria-label="작업 중"></span>
{:else if mark === 'done'}
  <span class="wm done" title="작업이 끝났습니다 (아직 확인 안 함)" aria-label="작업 끝남">✓</span>
{:else if mark === 'input'}
  <span class="wm input" title="확인을 기다립니다 (승인·선택)" aria-label="확인 필요">!</span>
{:else if bg}
  <span class="wm bg" title={backgroundTitle(bg)} aria-label="백그라운드에서 실행 중"></span>
{/if}

<style>
  .wm {
    flex-shrink: 0;
    margin-left: 5px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    line-height: 1;
  }
  .spin {
    width: 8px; height: 8px;
    border: 2px solid #444;
    border-top-color: var(--wm-color, #4080ff);
    border-radius: 50%;
    animation: wm-spin 0.9s linear infinite;
  }
  @keyframes wm-spin { to { transform: rotate(360deg); } }
  /* Still, all teal: set apart from the spinner (moving, one colored arc),
     ✓ green, ! orange and the schedule clock's light blue. */
  .bg {
    width: 8px; height: 8px;
    border: 2px solid #2ec4b6;
    border-radius: 50%;
  }
  .done, .input {
    width: 13px; height: 13px;
    border-radius: 50%;
    font-size: 9px;
    font-weight: 700;
    color: #111;
  }
  .done { background: #5cb85c; }
  .input { background: #f0a030; }
  @media (prefers-reduced-motion: reduce) {
    .spin { animation: none; border-color: var(--wm-color, #4080ff); }
  }
</style>
