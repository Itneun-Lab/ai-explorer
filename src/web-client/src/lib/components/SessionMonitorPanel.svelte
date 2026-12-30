<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';
  import { HttpClient } from '../api/httpClient';
  import { keepsConversation, type ResourceSnapshot, type SessionResources, type SessionRow } from '../api/types';
  import { TOOL_COLORS, TOOL_LABELS } from '../constants';
  import { sessionsStore } from '../stores/sessionsStore.svelte';
  import { groupsStore } from '../stores/groupsStore.svelte';
  import { settingsStore } from '../stores/settingsStore.svelte';
  import { locate } from '../groups/groupModel';
  import { standbyFocus } from '../stores/standbyFocus.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { closeTab, discardTab, closedSessions, focusTab, HANDOFF_HINT, suspendTab, wantsHandoffHint } from '../tabActions';
  import { workStateStore } from '../stores/workStateStore.svelte';
  import { folderName, formatDuration } from '../workDone';
  import ContextMenu from './ContextMenu.svelte';
  import ConfirmModal from './ConfirmModal.svelte';

  let { onClose }: { onClose: () => void } = $props();

  const client = new HttpClient();
  const POLL_MS = 2000;
  /** Output this recent counts as "출력 중" — closing it interrupts work. */
  const BUSY_MS = 10_000;

  let snap = $state<ResourceSnapshot | null>(null);
  let loadError = $state<string | null>(null);
  /** Closed tabs, listed under the running ones: no process, their memory is
   *  already free. Read from the tab list, not the poll. 세로탭 그룹: not
   *  those of a closed group (최근 그룹 열기 brings them back with it). */
  const closed = $derived(closedSessions(sessionsStore.sessions)
    .filter((s) => settingsStore.screenStyle !== 'groups' || locate(groupsStore.arrangement, s.id) !== null));
  let now = $state(Date.now());
  /** Row order. Kept stable between polls so a row never moves under the
   *  pointer; re-sorted by memory only on open and on 정렬. */
  let order = $state<string[]>([]);
  let resortNext = true;
  /** The one row whose details are shown (우클릭 › 세부정보 보기). Rows stay a
   *  single line otherwise, so a long list stays readable. */
  let detailSid = $state<string | null>(null);
  let ctx = $state<{ sid: string; x: number; y: number } | null>(null);
  /** 'discard': 탭 닫기 on a closed tab (nothing runs, the tab just goes). */
  let confirm = $state<{ kind: 'suspend' | 'close' | 'discard'; sid: string } | null>(null);
  let panelEl = $state<HTMLElement | null>(null);

  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;

  async function poll(): Promise<void> {
    if (inFlight || document.hidden) return;
    inFlight = true;
    try {
      const s = await client.getResources();
      now = Date.now();
      snap = s;
      loadError = null;
      const live = new Set(s.sessions.map((r) => r.sessionId));
      const byMemory = [...s.sessions].sort((a, b) => b.memory - a.memory).map((r) => r.sessionId);
      if (resortNext) {
        order = byMemory;
        resortNext = false;
      } else {
        const kept = order.filter((id) => live.has(id));
        order = [...kept, ...byMemory.filter((id) => !kept.includes(id))];
      }
    } catch (err) {
      loadError = err instanceof Error ? err.message : String(err);
    } finally {
      inFlight = false;
    }
  }

  onMount(() => {
    void poll();
    timer = setInterval(() => { void poll(); }, POLL_MS);
  });
  onDestroy(() => { if (timer) clearInterval(timer); });

  function resort(): void {
    resortNext = true;
    void poll();
  }

  interface Row { res: SessionResources; s: SessionRow }
  const rows = $derived.by((): Row[] => {
    if (!snap) return [];
    const res = new Map(snap.sessions.map((r) => [r.sessionId, r]));
    const meta = new Map(sessionsStore.sessions.map((s) => [s.id, s]));
    const out: Row[] = [];
    for (const id of order) {
      const r = res.get(id);
      const s = meta.get(id);
      if (r && s && s.status === 'running') out.push({ res: r, s });
    }
    return out;
  });
  const total = $derived(rows.reduce((n, r) => n + r.res.memory, 0));

  function fmt(bytes: number): string {
    const mb = bytes / (1024 * 1024);
    return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
  }

  const labelOf = (s: SessionRow): string => s.tabLabel ?? folderName(s.cwd);

  const WHEN_TIP = 'Claude·Codex 탭은 CLI가 알려 주는 작업 상태(작업 중 · 확인 필요 · 완료)를, 다른 탭은 마지막으로 작업 출력을 낸 때를 보여 줍니다(앱을 연 뒤로 없으면 —).';

  /** "출력 중" = the tab printed work within BUSY_MS. Not just any output:
   *  claude answers each mouse move with escape codes and an idle codex
   *  ticks its status line, so the daemon counts visible text only. */
  function isBusy(r: SessionResources): boolean {
    // claude/codex: the CLI's own title says whether it works (workState).
    const w = workStateStore.get(r.sessionId);
    if (w && w.state !== 'idle') return w.state === 'working';
    return r.lastBusyAt != null && now - r.lastBusyAt < BUSY_MS;
  }

  function relAgo(t: number): string {
    const sec = Math.max(0, Math.floor((now - t) / 1000));
    if (sec < 60) return '방금';
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}분 전`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}시간 전`;
    return `${Math.floor(hr / 24)}일 전`;
  }

  /** Any output lately, work or not — the broad signal, for asking before
   *  세션 닫기: a slow job printing a line every few seconds isn't "출력 중"
   *  but still shouldn't be cut off without a word. */
  function recentOutput(r: SessionResources): boolean {
    return isBusy(r) || (r.lastSeenAt !== null && now - r.lastSeenAt < BUSY_MS);
  }

  /** How long ago the tab last did work, short enough for the one-line row.
   *  Work (lastBusyAt), not any output (lastSeenAt): an idle CLI redraws
   *  whenever the mouse passes over it or its screen is shown again, which
   *  kept finished tabs at "방금". lastBusyAt lives in the daemon's memory,
   *  so a tab that has not worked since the app started has none. */
  function ago(r: SessionResources): string {
    const w = workStateStore.get(r.sessionId);
    if (w?.state === 'working') return '작업 중';
    if (w?.state === 'input') return '확인 필요';
    if (w?.unfinished) return '백그라운드 실행 중';
    if (w?.state === 'done') return `완료 · ${relAgo(w.since)}`;
    if (isBusy(r)) return '출력 중';
    if (r.lastBusyAt == null) return '—';
    const sec = Math.max(0, Math.floor((now - r.lastBusyAt) / 1000));
    if (sec < 60) return '방금';
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}분 전`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}시간 전`;
    return `${Math.floor(hr / 24)}일 전`;
  }

  function activity(r: SessionResources): string {
    const w = workStateStore.get(r.sessionId);
    if (w?.state === 'working') return `작업 중 · ${formatDuration(now - w.since)}째`;
    if (w?.state === 'input') return `승인이나 선택을 기다립니다 · ${relAgo(w.since)}`;
    if (w?.state === 'done') {
      let t = `${w.unfinished ? '답은 끝남' : '작업 끝남'} ${relAgo(w.since)}`;
      if (w.runMs !== undefined) t += ` · ${formatDuration(w.runMs)} 걸림`;
      if (w.background) t += ` · 백그라운드 셸 ${w.background}개 실행 중`;
      if (w.unfinished && w.agents) t += ` · 백그라운드 에이전트 ${w.agents}개 실행 중`;
      return t;
    }
    if (isBusy(r)) return '지금 출력 중';
    if (r.lastBusyAt == null) return '앱을 연 뒤로 작업 출력 없음';
    return `마지막 작업 출력 ${ago(r)}`;
  }

  const pressure = $derived.by(() => {
    if (!snap) return null;
    const { total: t, available } = snap.system;
    if (t <= 0) return null;
    const used = t - available;
    const ratio = used / t;
    return { used, total: t, available, ratio, level: ratio >= 0.9 ? 'high' : ratio >= 0.8 ? 'mid' : 'ok' };
  });

  async function toggleDetail(sid: string): Promise<void> {
    detailSid = detailSid === sid ? null : sid;
    if (!detailSid) return;
    // A row near the bottom would open its details out of view.
    await tick();
    panelEl?.querySelector('.detail')?.scrollIntoView({ block: 'nearest' });
  }

  function goTo(s: SessionRow): void {
    if (!focusTab(s)) {
      toastStore.show('이 탭은 지금 화면에 없는 창 영역에 있습니다.');
      return;
    }
    onClose();
    // A closed tab reopens on the next key — once the panel (a dialog, which
    // keeps the keyboard from it) is gone.
    if (closedOf(s.id)) void tick().then(() => standbyFocus.request());
  }

  function closedOf(sid: string): SessionRow | null {
    return closed.find((s) => s.id === sid) ?? null;
  }

  /** "40분 전" from when the session was closed. */
  const closedAgo = (s: SessionRow): string => relAgo(s.standbyAt ?? s.closedAt ?? now);

  /** Room the 4-item menu needs; the panel hugs the window's right edge, so
   *  a right-click on the memory column would otherwise open it off-screen. */
  const MENU_W = 160;
  const MENU_H = 150;

  function openMenu(e: MouseEvent, sid: string): void {
    e.preventDefault();
    e.stopPropagation();
    ctx = {
      sid,
      x: Math.max(4, Math.min(e.clientX, window.innerWidth - MENU_W)),
      y: Math.max(4, Math.min(e.clientY, window.innerHeight - MENU_H)),
    };
  }

  // A closed tab has no session to close: only its tab.
  const ctxItems = $derived([
    { label: ctx && detailSid === ctx.sid ? '세부정보 닫기' : '세부정보 보기', action: 'detail' },
    { label: '탭으로 이동', action: 'focus' },
    ...(ctx && closedOf(ctx.sid) ? [] : [{ label: '세션 닫기', action: 'suspend' }]),
    { label: '탭 닫기', action: 'close', danger: true },
  ]);

  function rowOf(sid: string): Row | null {
    return rows.find((r) => r.s.id === sid) ?? null;
  }

  function onCtxSelect(action: string): void {
    const rest = ctx ? closedOf(ctx.sid) : null;
    if (rest) {
      if (action === 'detail') void toggleDetail(rest.id);
      else if (action === 'focus') goTo(rest);
      else if (action === 'close') confirm = { kind: 'discard', sid: rest.id };
      return;
    }
    const row = ctx ? rowOf(ctx.sid) : null;
    if (!row) return;
    if (action === 'detail') void toggleDetail(row.s.id);
    else if (action === 'focus') goTo(row.s);
    // A look-alike row is easier to misclick than the tab itself: ask first
    // when closing would interrupt output, and always for 탭 닫기 (as the tab
    // bar does).
    else if (action === 'suspend') {
      // Claude·Codex always: the question carries the 인계 메모 hint.
      if (recentOutput(row.res) || wantsHandoffHint(row.s)) confirm = { kind: 'suspend', sid: row.s.id };
      else void run('suspend', row);
    } else if (action === 'close') confirm = { kind: 'close', sid: row.s.id };
  }

  async function run(kind: 'suspend' | 'close', row: Row): Promise<void> {
    const label = labelOf(row.s);
    // Window programs outlive the close, so they free nothing.
    const freed = fmt(row.res.processes.reduce((n, p) => (p.gui ? n : n + p.memory), 0));
    try {
      if (kind === 'suspend') await suspendTab(row.s);
      else await closeTab(row.s);
      toastStore.show(`'${label}' ${kind === 'suspend' ? '세션을' : '탭을'} 닫았습니다 · 약 ${freed} 확보`);
    } catch (err) {
      toastStore.show(`${kind === 'suspend' ? '세션' : '탭'} 닫기 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
    void poll();
  }

  async function discard(s: SessionRow): Promise<void> {
    try {
      await discardTab(s);
      toastStore.show(`'${labelOf(s)}' 탭을 닫았습니다`);
    } catch (err) {
      toastStore.show(`탭 닫기 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const confirmRow = $derived(confirm && confirm.kind !== 'discard' ? rowOf(confirm.sid) : null);
  const confirmRest = $derived(confirm?.kind === 'discard' ? closedOf(confirm.sid) : null);

  function acceptConfirm(): void {
    // Read them before clearing: they derive from `confirm`.
    const kind = confirm?.kind;
    const row = confirmRow;
    const rest = confirmRest;
    confirm = null;
    if (kind === 'discard' && rest) void discard(rest);
    else if (kind && kind !== 'discard' && row) void run(kind, row);
  }

  const listed = (sid: string): boolean => rows.some((r) => r.s.id === sid) || closedOf(sid) !== null;

  // The row vanished (tab closed or woken elsewhere): drop its stale menu /
  // dialog / details.
  $effect(() => {
    if (confirm && !confirmRow && !confirmRest) confirm = null;
    if (ctx && !listed(ctx.sid)) ctx = null;
    if (detailSid && snap && !listed(detailSid)) detailSid = null;
  });

  function onWindowKeydown(e: KeyboardEvent): void {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (ctx || confirm) return; // the menu / dialog closes first
    onClose();
  }

  function onWindowClick(e: MouseEvent): void {
    if (ctx || confirm) return;
    if (panelEl && e.target instanceof Node && panelEl.contains(e.target)) return;
    // A click on the confirm's backdrop cancels it (and has already cleared
    // `confirm` by now) — that must not close the panel too.
    if (e.target instanceof Element && e.target.closest('.overlay')) return;
    onClose();
  }
</script>

<svelte:window onkeydown={onWindowKeydown} onclick={onWindowClick} />

<div class="panel" bind:this={panelEl} role="dialog" aria-label="실행 중인 세션">
  <header>
    <h3>실행 중인 세션</h3>
    <button class="ghost" onclick={resort} title="메모리를 많이 쓰는 순서로 다시 정렬">정렬</button>
    <button class="ghost close" onclick={onClose} aria-label="닫기">×</button>
  </header>

  <div class="summary">
    <div>
      세션 <strong>{rows.length}</strong>개 · <strong>{fmt(total)}</strong>
      {#if snap?.app}<span class="muted"> · AI Explorer 앱 {fmt(snap.app.memory)}</span>{/if}
    </div>
    {#if pressure}
      <div class="pc" class:mid={pressure.level === 'mid'} class:high={pressure.level === 'high'}
           title="PC 전체의 물리 메모리">
        <span>PC 메모리 {fmt(pressure.used)} / {fmt(pressure.total)} · 여유 {fmt(pressure.available)}</span>
        <span class="bar"><span class="fill" style:width={`${Math.min(100, pressure.ratio * 100)}%`}></span></span>
      </div>
    {/if}
  </div>

  {#if loadError && !snap}
    <p class="note warn">불러오지 못했습니다: {loadError}</p>
  {:else if !snap}
    <p class="note">불러오는 중…</p>
  {:else if !snap.supported}
    <p class="note warn">이 환경에서는 프로세스 메모리를 읽을 수 없습니다.</p>
  {:else if rows.length === 0}
    <p class="note">실행 중인 세션이 없습니다.</p>
  {/if}

  <div class="scroll">
  {#if snap?.supported && rows.length > 0}
    <ul class="list">
      {#each rows as row (row.s.id)}
        {@const open = detailSid === row.s.id}
        <li>
          <div
            class="row" class:open class:selected={ctx?.sid === row.s.id || confirm?.sid === row.s.id}
            role="button" tabindex="0" aria-expanded={open}
            title={`${row.s.cwd}\n두 번 클릭: 탭으로 이동 · 우클릭: 세부정보·세션 닫기`}
            ondblclick={() => goTo(row.s)}
            oncontextmenu={(e) => openMenu(e, row.s.id)}
            onkeydown={(e) => { if (e.key === 'Enter') void toggleDetail(row.s.id); }}
          >
            <span class="dot" style:background={TOOL_COLORS[row.s.tool]}></span>
            <span class="tool">{TOOL_LABELS[row.s.tool]}</span>
            <span class="label">{labelOf(row.s)}</span>
            <span class="when" class:busy={isBusy(row.res)}
                  class:waiting={workStateStore.get(row.s.id)?.state === 'input'}
                  title={WHEN_TIP}>{ago(row.res)}</span>
            <span class="mem">{fmt(row.res.memory)}</span>
          </div>
          {#if open}
            <div class="detail">
              <div class="kv"><span class="k">경로</span><span class="v path" title={row.s.cwd}>{row.s.cwd}</span></div>
              <div class="kv"><span class="k">상태</span><span class="v" class:busy={isBusy(row.res)}>{activity(row.res)}</span></div>
              <div class="kv">
                <span class="k">메모리</span>
                <span class="v">
                  {fmt(row.res.memory)}
                  <span class="muted" title="프로세스들이 예약해 둔 메모리(작업 관리자의 '커밋 크기')"> · 커밋 {fmt(row.res.commit)}</span>
                  {#if !row.res.tracked}<span class="muted" title="이 탭은 하위 프로세스를 추적하지 못해 셸만 계산했습니다"> · 하위 미집계</span>{/if}
                </span>
              </div>
              <div class="kv"><span class="k">프로세스</span><span class="v">{row.res.processes.length}개</span></div>
              <ul class="procs">
                {#each row.res.processes as p (p.pid)}
                  <li>
                    <span class="pname">{p.name || '(알 수 없음)'}</span>
                    {#if p.gui}<span class="tag" title="창 프로그램은 세션·탭을 닫아도 계속 실행됩니다">창 프로그램</span>{/if}
                    <span class="pid">#{p.pid}</span>
                    <span class="pmem" title={`커밋 ${fmt(p.commit)}`}>{fmt(p.memory)}</span>
                  </li>
                {/each}
              </ul>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if closed.length > 0}
    <div class="section" title="세션 닫기나 유휴 탭 자동 종료로 닫힌 탭입니다. 다시 열면 같은 대화로 이어집니다.">
      세션 닫힘 {closed.length} · 메모리 해제됨
    </div>
    <ul class="list">
      {#each closed as s (s.id)}
        {@const open = detailSid === s.id}
        <li>
          <div
            class="row rest" class:open class:selected={ctx?.sid === s.id || confirm?.sid === s.id}
            role="button" tabindex="0" aria-expanded={open}
            title={`${s.cwd}\n두 번 클릭: 탭으로 이동(키를 누르면 다시 엶) · 우클릭: 세부정보·탭 닫기`}
            ondblclick={() => goTo(s)}
            oncontextmenu={(e) => openMenu(e, s.id)}
            onkeydown={(e) => { if (e.key === 'Enter') void toggleDetail(s.id); }}
          >
            <span class="dot hollow" style:border-color={TOOL_COLORS[s.tool]}></span>
            <span class="tool">{TOOL_LABELS[s.tool]}</span>
            <span class="label">{labelOf(s)}</span>
            <span class="when" title="세션을 닫은 때">닫힘·{closedAgo(s)}</span>
            <span class="mem freed" title="닫힌 세션에는 프로세스가 없습니다">—</span>
          </div>
          {#if open}
            <div class="detail">
              <div class="kv"><span class="k">경로</span><span class="v path" title={s.cwd}>{s.cwd}</span></div>
              <div class="kv"><span class="k">상태</span><span class="v">{closedAgo(s)} 닫힘{keepsConversation(s) ? ' · 다시 열면 같은 대화로 이어짐' : ''}</span></div>
              <div class="kv"><span class="k">메모리</span><span class="v">해제됨 · 실행 중인 프로세스 없음</span></div>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
  </div>

  <p class="hint">
    {#if snap && !snap.exact}메모리는 작업 집합 기준{:else}메모리는 작업 관리자 '메모리' 기준{/if}이며 하위 프로세스(MCP 서버·셸 등)를 포함합니다.
    우클릭 › <strong>세션 닫기</strong>는 메모리를 돌려받고 탭은 남겨 둡니다(다시 열면 대화를 이어서 시작).
    {#if closed.length > 0}닫힌 탭은 두 번 클릭해 탭으로 가서 키를 누르면 다시 열립니다.{/if}
  </p>
</div>

{#if ctx}
  <ContextMenu x={ctx.x} y={ctx.y} items={ctxItems} onSelect={onCtxSelect} onClose={() => (ctx = null)} />
{/if}

{#if confirm && confirmRow}
  {@const r = confirmRow}
  {@const kind = confirm.kind}
  <ConfirmModal
    title={kind === 'suspend' ? '세션 닫기' : '탭 종료'}
    message={kind === 'suspend'
      ? (recentOutput(r.res)
          ? `'${labelOf(r.s)}'(${r.s.cwd})은(는) ${isBusy(r.res) ? '지금 출력 중입니다' : '방금 출력이 있었습니다'}. 세션을 닫으면 진행 중인 작업이 중단됩니다. 탭은 남고, 누르면 대화를 이어서 다시 시작합니다.`
          : `'${labelOf(r.s)}'(${r.s.cwd}) 세션을 닫을까요? 탭은 남고, 누르면 대화를 이어서 다시 시작합니다.`)
        + (wantsHandoffHint(r.s) ? `\n\n${HANDOFF_HINT}` : '')
      : `'${labelOf(r.s)}'(${r.s.cwd}) 탭을 종료하시겠습니까? 실행 중인 ${TOOL_LABELS[r.s.tool]} 세션이 종료됩니다.`}
    confirmLabel={kind === 'suspend' ? '세션 닫기' : '종료'}
    cancelLabel="취소"
    onConfirm={acceptConfirm}
    onCancel={() => { confirm = null; }}
  />
{:else if confirm && confirmRest}
  {@const s = confirmRest}
  <ConfirmModal
    title="탭 닫기"
    message={`'${labelOf(s)}'(${s.cwd}) 탭을 닫으시겠습니까? 세션이 닫혀 있어 실행 중인 작업은 없습니다. 탭이 목록에서 사라집니다.`}
    confirmLabel="닫기"
    cancelLabel="취소"
    onConfirm={acceptConfirm}
    onCancel={() => { confirm = null; }}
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
  header { display: flex; align-items: center; gap: 6px; padding: 8px 10px 4px 12px; }
  h3 { margin: 0; flex: 1; font-size: 0.9rem; font-weight: 600; }
  button.ghost {
    background: transparent; border: 1px solid #3c3c3c; color: #bbb; border-radius: 4px;
    padding: 2px 8px; cursor: pointer; font-size: 0.78rem;
  }
  button.ghost:hover { background: #2f2f2f; color: #fff; }
  button.close { border: 0; font-size: 1rem; padding: 0 6px; }
  .summary { padding: 2px 12px 8px; border-bottom: 1px solid #333; display: flex; flex-direction: column; gap: 5px; }
  .muted { color: #888; }
  .pc { display: flex; align-items: center; gap: 8px; color: #aaa; font-size: 0.76rem; }
  .pc .bar { flex: 1; height: 5px; background: #333; border-radius: 3px; overflow: hidden; min-width: 60px; }
  .pc .fill { display: block; height: 100%; background: #4f9d69; }
  .pc.mid { color: #e0b050; } .pc.mid .fill { background: #d9a43a; }
  .pc.high { color: #ff8a80; } .pc.high .fill { background: #d9534f; }
  .note { margin: 10px 12px; color: #999; }
  .note.warn { color: #f0c060; }
  .scroll { overflow-y: auto; flex: 1; min-height: 0; }
  .list { list-style: none; margin: 0; padding: 4px; }
  .section {
    padding: 7px 12px 3px; border-top: 1px solid #333; color: #888; font-size: 0.74rem;
  }
  .row {
    display: flex; align-items: center; gap: 8px; padding: 4px 8px; border-radius: 4px; cursor: default;
    outline: none; white-space: nowrap;
  }
  .row:hover, .row:focus-visible { background: #2d2d30; }
  .row.open { background: #2a2d2e; }
  .row.selected { background: #264f78; }
  .dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
  /* Hollow ring: the tab is kept, but nothing runs for it. */
  .dot.hollow { background: transparent; border: 2px solid; box-sizing: border-box; }
  .row.rest .label { color: #aaa; font-weight: normal; }
  .tool { color: #999; font-size: 0.75rem; flex: none; }
  .label { flex: 1; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
  .when {
    flex: none; width: 84px; text-align: right; color: #888; font-size: 0.74rem;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .when.waiting { color: #f0a030; }
  .busy { color: #6cc24a; }
  .mem { flex: none; width: 60px; text-align: right; font-variant-numeric: tabular-nums; font-weight: 600; }
  .mem.freed { color: #777; font-weight: normal; }
  .detail {
    margin: 0 0 4px 12px; padding: 4px 8px 4px 10px; border-left: 1px solid #3a3a3a;
    color: #bbb; font-size: 0.76rem;
  }
  .kv { display: flex; gap: 8px; padding: 1px 0; min-width: 0; }
  .k { flex: none; width: 48px; color: #888; }
  .v { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* Shown on demand, so the whole path (its tail names the folder) wraps in. */
  .v.path { font-family: Consolas, 'Cascadia Mono', 'Malgun Gothic', monospace; white-space: normal; word-break: break-all; }
  .procs { list-style: none; margin: 3px 0 0; padding: 3px 0 0; border-top: 1px solid #333; }
  .procs li { display: flex; align-items: center; gap: 6px; padding: 2px 0; }
  .pname { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pid { color: #777; font-variant-numeric: tabular-nums; }
  .pmem { width: 64px; text-align: right; font-variant-numeric: tabular-nums; }
  .tag { font-size: 0.68rem; color: #c8a2ff; border: 1px solid #5a4a7a; border-radius: 3px; padding: 0 4px; flex: none; }
  .hint { margin: 0; padding: 7px 12px 9px; border-top: 1px solid #333; color: #888; font-size: 0.72rem; line-height: 1.5; }
</style>
