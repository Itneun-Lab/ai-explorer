<script lang="ts">
  import { onMount } from 'svelte';
  import { scheduleStore } from '../stores/scheduleStore.svelte';
  import { sessionsStore } from '../stores/sessionsStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { focusTab } from '../tabActions';
  import { clockText } from '../usageFormat';
  import { nextText, outcomeText, targetText, whenText, workEndText } from '../scheduleFormat';
  import type { ScheduleRunView, ScheduleView } from '../api/types';
  import ConfirmModal from './ConfirmModal.svelte';

  /**
   * 예약 작업 — the schedules set on tabs (added from a tab by the
   * tab-schedule skill) and their run log, under the title bar's clock
   * button (same spot and look as 사용량 and 실행 중인 세션).
   */
  let { onClose }: { onClose: () => void } = $props();

  let panelEl: HTMLDivElement | undefined = $state();
  let view = $state<'list' | 'runs'>('list');
  let now = $state(Date.now());
  /** Schedules with a request in flight (their buttons wait). */
  let busy = $state<ReadonlySet<string>>(new Set());
  let confirmRemove = $state<ScheduleView | null>(null);
  /** 지금 실행 asks first: it types the prompt into the tab (a click on the
   *  wrong row would start work nobody meant to). */
  let confirmRun = $state<ScheduleView | null>(null);
  /** The schedule whose prompt is unfolded (one at a time). */
  let openPrompt = $state<string | null>(null);

  onMount(() => {
    void scheduleStore.load();
    void scheduleStore.loadRuns();
    const timer = setInterval(() => { now = Date.now(); }, 30_000);
    return () => clearInterval(timer);
  });

  function refresh(): void {
    now = Date.now();
    void scheduleStore.load();
    void scheduleStore.loadRuns();
  }

  const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

  async function act(s: ScheduleView, what: string, f: () => Promise<void>): Promise<void> {
    if (busy.has(s.id)) return;
    busy = new Set(busy).add(s.id);
    try {
      await f();
    } catch (err) {
      toastStore.show(`예약 ‘${s.name}’ ${what} 실패: ${message(err)}`);
    } finally {
      const next = new Set(busy);
      next.delete(s.id);
      busy = next;
    }
  }

  const toggle = (s: ScheduleView): Promise<void> => act(s, s.enabled ? '끄기' : '켜기', () => scheduleStore.setEnabled(s.id, !s.enabled));
  const runNow = (s: ScheduleView): Promise<void> => act(s, '실행', async () => {
    await scheduleStore.runNow(s.id);
    toastStore.show(`‘${s.name}’을(를) 곧 실행합니다. 탭이 쉬고 있을 때 넣습니다.`);
  });

  function acceptRun(): void {
    const s = confirmRun;
    confirmRun = null;
    if (s) void runNow(s);
  }

  /** What 지금 실행 will do, in the words of the tab's state. */
  function runMessage(s: ScheduleView): string {
    const tab = s.target.label ? `‘${s.target.label}’ 탭` : '대상 탭';
    const reopen = s.target.state === 'cli-off' ? ' CLI가 꺼져 있어 같은 대화로 다시 시작합니다.'
      : s.target.state === 'standby' || s.target.state === 'closed' ? ' 탭이 쉬고 있어 같은 대화로 다시 엽니다.'
      : s.target.state === 'gone' ? ' 대상 탭이 없어 실행되지 않을 수 있습니다.'
      : '';
    return `‘${s.name}’ 예약을 지금 실행할까요? ${tab}이 쉬고 있을 때 프롬프트를 넣습니다.${reopen} 예약 시각은 그대로입니다.`;
  }

  function acceptRemove(): void {
    const s = confirmRemove;
    confirmRemove = null;
    if (s) void act(s, '지우기', () => scheduleStore.remove(s.id));
  }

  async function copyPrompt(s: ScheduleView): Promise<void> {
    try {
      await navigator.clipboard.writeText(s.prompt);
      toastStore.show(`‘${s.name}’ 프롬프트를 복사했습니다.`);
    } catch (err) {
      toastStore.show(`복사하지 못했습니다: ${message(err)}`);
    }
  }

  function goToTarget(s: ScheduleView): void {
    const row = sessionsStore.sessions.find((x) => x.id === s.target.sessionId);
    if (row && focusTab(row)) { onClose(); return; }
    toastStore.show('지금 화면에 없는 탭입니다. 예약 시각이 되면 다시 엽니다.');
  }

  /** The run is the one still following its tab. */
  function watching(r: ScheduleRunView): boolean {
    const s = scheduleStore.schedules.find((x) => x.id === r.scheduleId);
    return !!s?.watching && s.lastRun?.id === r.id;
  }

  function stateLine(s: ScheduleView): { text: string; tone: string } | null {
    if (s.running) return { text: s.running.waitingReason ? `기다리는 중: ${s.running.waitingReason}` : '실행 중', tone: 'quiet' };
    if (!s.lastRun) return null;
    const o = outcomeText(s.lastRun);
    const end = workEndText(s.lastRun, now, s.watching);
    return { text: `지난 실행 ${clockText(Date.parse(s.lastRun.slotAt), now)} · ${o.text}${end ? ` · ${end}` : ''}`, tone: o.tone };
  }

  function onWindowKeydown(e: KeyboardEvent): void {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (confirmRemove || confirmRun) return; // the dialog closes first
    onClose();
  }

  function onWindowClick(e: MouseEvent): void {
    if (confirmRemove || confirmRun) return;
    if (panelEl && e.target instanceof Node && panelEl.contains(e.target)) return;
    // A click on the confirm's backdrop cancels it (and has already cleared
    // `confirmRemove` by now) — that must not close the panel too.
    if (e.target instanceof Element && e.target.closest('.overlay')) return;
    onClose();
  }
</script>

<svelte:window onkeydown={onWindowKeydown} onclick={onWindowClick} />

<div class="panel" bind:this={panelEl} role="dialog" aria-label="예약 작업">
  <header>
    <h3>예약 작업</h3>
    <button class="ghost" onclick={refresh}>새로고침</button>
    <button class="ghost close" onclick={onClose} aria-label="닫기">×</button>
  </header>

  <div class="views" role="tablist">
    <button role="tab" class:on={view === 'list'} aria-selected={view === 'list'} onclick={() => (view = 'list')}>
      예약 {scheduleStore.schedules.length}
    </button>
    <button role="tab" class:on={view === 'runs'} aria-selected={view === 'runs'} onclick={() => { view = 'runs'; void scheduleStore.loadRuns(); }}>
      실행 기록
    </button>
  </div>

  {#if scheduleStore.error}<p class="msg warn">불러오지 못했습니다: {scheduleStore.error}</p>{/if}

  <div class="rows">
    {#if view === 'list'}
      {#if scheduleStore.schedules.length === 0}
        <p class="empty">
          탭에서 Claude·Codex에게 '매일 밤 10시에 ○○ 예약해줘'라고 하면 여기에 추가됩니다.
          설정 › 스킬에서 AI Explorer 스킬 묶음을 적용(업데이트)해야 합니다.
        </p>
      {/if}
      {#each scheduleStore.schedules as s (s.id)}
        {@const target = targetText(s.target)}
        {@const st = stateLine(s)}
        {@const wait = busy.has(s.id)}
        <section class="sched" class:off={!s.enabled}>
          <div class="line">
            <label class="toggle-label" title={s.enabled ? '끄기' : '켜기'}>
              <span class="toggle-track" class:on={s.enabled}>
                <!-- The switch moves when the daemon answers, not on the click
                     (a refused change would otherwise leave it showing wrong). -->
                <input class="sr-only" type="checkbox" checked={s.enabled} disabled={wait}
                       onclick={(e) => { e.preventDefault(); void toggle(s); }} aria-label={`‘${s.name}’ 켜기`} />
                <span class="toggle-thumb"></span>
              </span>
            </label>
            <span class="name" title={s.name}>{s.name}</span>
            <button class="ghost" disabled={wait || !!s.running} onclick={() => (confirmRun = s)}
                    title="예약 시각을 기다리지 않고 지금 넣습니다(탭이 쉬고 있을 때)">지금 실행</button>
            <button class="ghost close" disabled={wait} onclick={() => (confirmRemove = s)} aria-label={`‘${s.name}’ 지우기`}>×</button>
          </div>
          <div class="sub">
            <span>{whenText(s)}</span>
            <span class="next">{nextText(s, now)}</span>
            <button class="more" aria-expanded={openPrompt === s.id}
                    aria-label={`${s.name} 프롬프트 ${openPrompt === s.id ? '접기' : '보기'}`}
                    onclick={() => (openPrompt = openPrompt === s.id ? null : s.id)}>
              {openPrompt === s.id ? '프롬프트 접기' : '프롬프트 보기'}
            </button>
          </div>
          <button class="target {target.tone}" onclick={() => goToTarget(s)} title="이 탭으로 이동">{target.text}</button>
          {#if st}<p class="state {st.tone}">{st.text}</p>{/if}
          {#if openPrompt === s.id}
            <div class="prompt">
              <pre aria-label={`‘${s.name}’ 프롬프트`}>{s.prompt}</pre>
              <div class="prompt-tools">
                <span>{s.prompt.length.toLocaleString()}자</span>
                <button class="ghost" aria-label={`${s.name} 프롬프트 복사`} onclick={() => void copyPrompt(s)}>복사</button>
              </div>
            </div>
          {/if}
        </section>
      {/each}
    {:else}
      {#if scheduleStore.runs.length === 0}<p class="empty">아직 실행 기록이 없습니다.</p>{/if}
      {#each scheduleStore.runs as r (r.id)}
        {@const o = outcomeText(r)}
        {@const end = workEndText(r, now, watching(r))}
        <section class="run">
          <div class="line">
            <span class="when">{r.manual ? '지금 실행 · ' : ''}{clockText(Date.parse(r.slotAt), now)}</span>
            <span class="name">{r.scheduleName}</span>
          </div>
          <div class="sub">
            <span class="who">{r.targetLabel ?? ''}</span>
            <span class="outcome {o.tone}">{o.text}</span>
          </div>
          {#if end}<p class="state">{end}</p>{/if}
        </section>
      {/each}
    {/if}
  </div>

  <p class="hint">
    시간이 되면 그 탭이 쉬고 있을 때 프롬프트를 넣습니다(작업 중이면 10분마다 다시 확인). 탭이 닫혀 있거나 CLI가 꺼져 있으면 같은 대화로 다시 엽니다.
    앱이 켜져 있어야 실행됩니다.
  </p>
</div>

{#if confirmRun}
  <ConfirmModal
    title="지금 실행"
    message={runMessage(confirmRun)}
    confirmLabel="실행"
    cancelLabel="취소"
    onConfirm={acceptRun}
    onCancel={() => { confirmRun = null; }}
  />
{/if}

{#if confirmRemove}
  <ConfirmModal
    title="예약 지우기"
    message={`‘${confirmRemove.name}’ 예약을 지울까요? 실행 기록은 남습니다.`}
    confirmLabel="지우기"
    cancelLabel="취소"
    onConfirm={acceptRemove}
    onCancel={() => { confirmRemove = null; }}
  />
{/if}

<style>
  .panel {
    position: fixed; top: 36px; right: 8px; z-index: 45;
    width: 480px; max-width: calc(100vw - 16px); max-height: calc(100vh - 52px);
    display: flex; flex-direction: column;
    background: #252526; color: #ddd; border: 1px solid #3c3c3c; border-radius: 6px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
    font-size: 0.82rem;
  }
  header { display: flex; align-items: center; gap: 6px; padding: 8px 10px 6px 12px; border-bottom: 1px solid #333; }
  h3 { margin: 0; flex: 1; font-size: 0.9rem; font-weight: 600; }
  button.ghost {
    background: transparent; border: 1px solid #3c3c3c; color: #bbb; border-radius: 4px;
    padding: 2px 8px; cursor: pointer; font-size: 0.76rem; flex: none;
  }
  button.ghost:hover:not(:disabled) { background: #2f2f2f; color: #fff; }
  button.ghost:disabled { opacity: 0.45; cursor: default; }
  button.close { border: 0; font-size: 1rem; padding: 0 6px; }

  .views { display: flex; gap: 2px; padding: 6px 10px 0; border-bottom: 1px solid #333; }
  .views button {
    background: transparent; border: 0; border-bottom: 2px solid transparent; color: #999;
    padding: 4px 10px 5px; cursor: pointer; font-size: 0.8rem;
  }
  .views button.on { color: #fff; border-bottom-color: #4080ff; }

  .rows { overflow-y: auto; flex: 1; min-height: 0; padding: 2px 0; }
  .sched, .run { padding: 8px 12px 8px; border-bottom: 1px solid #2f2f2f; }
  .sched:last-child, .run:last-child { border-bottom: 0; }
  .sched.off .name, .sched.off .sub { opacity: 0.55; }
  .line { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .name { flex: 1; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sub { display: flex; flex-wrap: wrap; gap: 2px 12px; margin-top: 3px; color: #aaa; font-size: 0.76rem; }
  .sched .sub { padding-left: 44px; }
  .next { color: #9cc3ff; }
  .target {
    display: block; margin: 3px 0 0 44px; padding: 0; background: transparent; border: 0; cursor: pointer;
    color: #bbb; font-size: 0.76rem; text-align: left; max-width: calc(100% - 44px);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .target:hover { color: #fff; text-decoration: underline; }
  .target.quiet { color: #999; }
  .target.danger, .outcome.danger, .state.danger { color: #ff8a80; }
  .state { margin: 3px 0 0; color: #999; font-size: 0.74rem; line-height: 1.45; }
  .sched .state { padding-left: 44px; }
  .state.ok, .outcome.ok { color: #7fb98f; }
  .state.warn, .outcome.warn { color: #e0b050; }
  .sub .more {
    margin-left: auto; padding: 0; background: transparent; border: 0; cursor: pointer;
    color: #9cc3ff; font-size: 0.74rem;
  }
  .sub .more:hover { color: #fff; text-decoration: underline; }
  .prompt { margin: 6px 0 0 44px; border: 1px solid #333; border-radius: 4px; background: #1e1e1e; }
  .prompt pre {
    margin: 0; padding: 6px 8px; max-height: 260px; overflow: auto;
    white-space: pre-wrap; word-break: break-word; user-select: text;
    font-family: Consolas, 'D2Coding', monospace; font-size: 0.74rem; line-height: 1.5; color: #ccc;
  }
  .prompt-tools {
    display: flex; align-items: center; justify-content: flex-end; gap: 8px;
    padding: 4px 6px; border-top: 1px solid #333; color: #888; font-size: 0.72rem;
  }
  .when { flex: none; color: #aaa; font-variant-numeric: tabular-nums; }
  .who { color: #999; }

  .msg { margin: 6px 12px 0; font-size: 0.78rem; }
  .msg.warn { color: #f0c060; }
  .empty { margin: 0; padding: 14px 14px; color: #999; line-height: 1.6; font-size: 0.8rem; }
  .hint { margin: 0; padding: 7px 12px 9px; border-top: 1px solid #333; color: #888; font-size: 0.72rem; line-height: 1.5; }

  /* The on/off switch (as in 설정). */
  .toggle-label { display: flex; align-items: center; cursor: pointer; user-select: none; flex: none; }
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
</style>
