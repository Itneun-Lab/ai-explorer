<script lang="ts">
  import { tick } from 'svelte';
  import ContextMenu from './ContextMenu.svelte';
  import ConfirmModal from './ConfirmModal.svelte';
  import TabMenu from './TabMenu.svelte';
  import GroupFolderIcon from './GroupFolderIcon.svelte';
  import TabLauncher from './TabLauncher.svelte';
  import { paneCellDimensions, SLOT_FRAME } from '../terminal/measure';
  import { getInstance } from '../terminal/instanceRegistry';
  import { giveKeyboardBack } from '../terminal/keyboard';
  import { standbyFocus } from '../stores/standbyFocus.svelte';
  import { groupUi } from '../groups/groupUi.svelte';
  import { groupsStore } from '../stores/groupsStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { HANDOFF_HINT, suspendTab, wantsHandoffHint } from '../tabActions';
  import type { TabMenuAction } from '../tabMenu';
  import { closedAgo, locate, slotCount, type GroupLayout } from '../groups/groupModel';
  import { GROUP_COLORS, GROUP_COLOR_HEX, GROUP_COLOR_LABELS, type GroupColor } from '../groups/groupColors';
  import { TOOL_COLORS, TOOL_LABELS } from '../constants';
  import type { SessionRow } from '../api/types';

  const SLOT_MARKS = ['①', '②', '③', '④'];
  const req = $derived(groupUi.menu);
  const err = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  const label = (s: SessionRow): string => s.tabLabel ?? TOOL_LABELS[s.tool];

  // ─── Menu items ────────────────────────────────────────────────────────
  const items = $derived.by(() => {
    const r = req;
    if (!r) return [];
    if (r.kind === 'add') {
      const out = [
        { label: '2분할 그룹 만들기', action: 'new-two' },
        { label: '4분할 그룹 만들기', action: 'new-four' },
        { label: '새 미배치 탭 (그룹 없이)…', action: 'new-tab' },
      ];
      // Only when there is a closed group to bring back.
      if (groupsStore.closedGroups.length > 0) out.push({ label: '최근 그룹 열기…', action: 'recent-groups' });
      return out;
    }
    if (r.kind === 'group') {
      const g = groupsStore.group(r.groupId);
      if (!g) return [];
      const idx = groupsStore.sorted.findIndex((x) => x.id === g.id);
      const out: { label: string; action: string; danger?: boolean }[] = [
        { label: '이름 바꾸기', action: 'rename-group' },
        g.layout === 'four' ? { label: '2분할로 바꾸기', action: 'layout-two' } : { label: '4분할로 바꾸기', action: 'layout-four' },
      ];
      if (idx > 0) out.push({ label: '위로 이동', action: 'up' });
      if (idx < groupsStore.sorted.length - 1) out.push({ label: '아래로 이동', action: 'down' });
      out.push({ label: '그룹 해제 (탭은 미배치로)', action: 'dissolve' });
      // 그룹 해제 sets the tabs loose (미배치) and the group is gone; 그룹 닫기
      // only hides the group, tabs and slots kept as they are, until it is
      // opened again from the + menu's 최근 그룹 열기.
      if (runningIn(g.id).length > 0) out.push({ label: '그룹 세션 닫기', action: 'suspend-group' });
      out.push({ label: '그룹 닫기', action: 'close-group' });
      return out;
    }
    return [];
  });

  // ─── Dialog state ──────────────────────────────────────────────────────
  let confirmShrink = $state<{ id: string; layout: GroupLayout; names: string[] } | null>(null);
  let confirmSuspendGroup = $state<string | null>(null);
  let confirmCloseGroup = $state<string | null>(null);

  // ─── 새 미배치 탭: a tab outside every group (its own screen) ───────────
  let looseLauncher: TabLauncher | undefined = $state(undefined);
  /** A lone tab fills the whole screen area right of the rail. */
  function measureLone(): { cols: number; rows: number } {
    return paneCellDimensions(document.querySelector('.groups-ws .screens') as HTMLElement | null, SLOT_FRAME);
  }

  async function onSelect(action: string): Promise<void> {
    const r = req;
    if (!r) return;
    try {
      if (r.kind === 'add') {
        if (action === 'new-two' || action === 'new-four') {
          const g = await groupsStore.createGroup(action === 'new-two' ? 'two' : 'four');
          groupUi.startRename(g.id); // type the name right away
        } else if (action === 'new-tab') {
          // ContextMenu closes itself after onSelect, and the 새 탭 menu closes
          // on any window click — open it after this click has finished.
          const at = { x: r.x, y: r.y };
          setTimeout(() => looseLauncher?.openMenuAt(at.x, at.y), 0);
        } else if (action === 'recent-groups') {
          // Same hand-over as the placement picker: this click is still being handled.
          const at = { x: r.x, y: r.y };
          setTimeout(() => groupUi.open({ kind: 'recent', ...at }), 0);
        }
        return;
      }
      if (r.kind === 'group') {
        const g = groupsStore.group(r.groupId);
        if (!g) return;
        if (action === 'rename-group') groupUi.startRename(g.id);
        else if (action === 'layout-two' || action === 'layout-four') {
          const layout: GroupLayout = action === 'layout-two' ? 'two' : 'four';
          const out = groupsStore.displacedBy(g.id, layout);
          if (out.length > 0) confirmShrink = { id: g.id, layout, names: out.map(label) };
          else await groupsStore.setLayout(g.id, layout);
        }
        else if (action === 'up') await groupsStore.moveGroup(g.id, -1);
        else if (action === 'down') await groupsStore.moveGroup(g.id, 1);
        else if (action === 'dissolve') await groupsStore.dissolve(g.id);
        else if (action === 'suspend-group') confirmSuspendGroup = g.id;
        else if (action === 'close-group') {
          // Running sessions end with the group: ask first, as 그룹 세션 닫기 does.
          if (groupsStore.runningTabs(g.id).length > 0) confirmCloseGroup = g.id;
          else await closeGroup(g.id);
        }
      }
    } catch (e) {
      toastStore.show(`작업 실패: ${err(e)}`);
    }
  }

  /** The group being right-clicked, for the colour row. */
  const menuGroup = $derived(req?.kind === 'group' ? groupsStore.group(req.groupId) ?? null : null);
  function pickColor(e: MouseEvent, id: string, color: GroupColor | null): void {
    groupUi.close();
    if (e.detail > 0) giveKeyboardBack(keyboardToTerminal);
    void groupsStore.setColor(id, color).catch((e: unknown) => toastStore.show(`그룹 색 저장 실패: ${err(e)}`));
  }

  /** A tab's terminal size: its slot when on screen; the rail can also
   *  reach a tab on a screen not shown (no size there), then the shown
   *  screen's slot. The slot resizes the new terminal once it shows. */
  function slotDims(sid: string): { cols: number; rows: number } {
    const el = document.querySelector(`[data-session-slot="${CSS.escape(sid)}"]`) as HTMLElement | null;
    if (el && el.getBoundingClientRect().width > 0) return paneCellDimensions(el);
    return paneCellDimensions(document.querySelector('.groups-ws .screen.shown .slot') as HTMLElement | null);
  }

  /** A menu was closed with Esc or its item clicked: the keyboard goes back from the 세로탭 row
   *  (or a slot's ⋯ button) to the focused slot (its terminal, or the
   *  closed tab's screen there). */
  function keyboardToTerminal(): void {
    const a = document.activeElement as HTMLElement | null;
    if (a && a.closest('.dock, .slot-head') && !a.matches('input, textarea')) a.blur();
    const sid = groupsStore.focusedSid();
    if (sid) getInstance(sid)?.focus();
    else standbyFocus.request();
  }

  /** A tab's menu items only the 세로탭 has: 그룹으로 이동… and 그룹에서 빼기.
   *  (The rest of a tab's menu is TabMenu's; a restart there shows the new tab
   *  in the old one's group slot — the daemon keeps it — and a failure leaves
   *  the old tab as 세션 닫힘 in that slot, which 다시 열기 restores.) */
  async function onTabOther(action: TabMenuAction, s: SessionRow, at: { x: number; y: number }): Promise<void> {
    try {
      if (action === 'place') {
        // ContextMenu closes itself after onSelect; reopen as the picker on the next tick.
        setTimeout(() => groupUi.open({ kind: 'place', sid: s.id, ...at }), 0);
      } else if (action === 'unassign') await groupsStore.unassign(s.id);
    } catch (e) {
      toastStore.show(`작업 실패: ${err(e)}`);
    }
  }

  const inGroup = (sid: string): boolean => {
    const at = locate(groupsStore.arrangement, sid);
    return !!at && 'groupId' in at;
  };

  /** The group's tabs whose CLI is still running. */
  function runningIn(groupId: string): SessionRow[] {
    return (groupsStore.arrangement.slots.get(groupId) ?? [])
      .filter((s): s is SessionRow => !!s && s.status === 'running');
  }

  /** 그룹 세션 닫기: end every running CLI in the group, like 세션 닫기 on
   *  each tab. The group and its tabs stay; each slot offers 다시 열기. */
  async function suspendGroup(id: string): Promise<void> {
    let done = 0;
    for (const s of runningIn(id)) {
      try { await suspendTab(s); done += 1; }
      catch (e) { toastStore.show(`'${label(s)}' 세션 닫기 실패: ${err(e)}`); }
    }
    if (done > 0) toastStore.show(`세션 ${done}개를 닫았습니다. 탭에서 '다시 열기'를 누르면 대화를 이어서 시작합니다.`);
  }

  /** 그룹 닫기: end every running CLI in the group (suspendTab, as 그룹 세션
   *  닫기 does), then hide the group. A session that will not close keeps the
   *  group open — a running tab would show it again at once. */
  async function closeGroup(id: string): Promise<void> {
    const g = groupsStore.group(id);
    if (!g) return;
    let failed = 0;
    for (const s of groupsStore.runningTabs(id)) {
      try { await suspendTab(s); }
      catch (e) { failed += 1; toastStore.show(`'${label(s)}' 세션 닫기 실패: ${err(e)}`); }
    }
    if (failed > 0) { toastStore.show(`'${g.name}' 그룹을 닫지 못했습니다. 세션을 닫은 뒤 다시 시도하세요.`); return; }
    try {
      await groupsStore.closeGroup(id);
      toastStore.show(`'${g.name}' 그룹을 닫았습니다. + 메뉴의 '최근 그룹 열기…'에서 다시 열 수 있습니다.`);
    } catch (e) { toastStore.show(`그룹 닫기 실패: ${err(e)}`); }
  }

  // ─── 최근 그룹 열기: the closed groups, newest first ────────────────────
  const isPicker = (kind: string | undefined): boolean => kind === 'place' || kind === 'recent';
  const closedTabCount = (id: string): number => groupsStore.arrangement.hidden.get(id)?.length ?? 0;
  /** Read once per opening (a relative time needs no ticking clock). */
  const recentNow = $derived(req?.kind === 'recent' ? Date.now() : 0);

  async function reopenGroup(id: string): Promise<void> {
    groupUi.close();
    try { await groupsStore.reopen(id); }
    catch (e) { toastStore.show(`그룹 열기 실패: ${err(e)}`); }
  }

  // ─── Placement picker: 1) 그룹 고르기 → 2) 영역 고르기 ──────────────────
  const placeSid = $derived(req?.kind === 'place' ? req.sid : null);
  const placeFrom = $derived(placeSid ? locate(groupsStore.arrangement, placeSid) : null);
  /** Step 2's group; null = the group list. */
  let pickGroupId = $state<string | null>(null);
  const pickGroup = $derived(pickGroupId ? groupsStore.group(pickGroupId) ?? null : null);
  $effect(() => { void placeSid; pickGroupId = null; });
  const usedOf = (id: string): number => (groupsStore.arrangement.slots.get(id) ?? []).filter(Boolean).length;
  const isFromGroup = (id: string): boolean => !!placeFrom && 'groupId' in placeFrom && placeFrom.groupId === id;

  async function placeInto(groupId: string, slot: number): Promise<void> {
    const sid = placeSid;
    groupUi.close();
    if (!sid) return;
    try {
      await groupsStore.place(sid, groupId, slot);
      groupsStore.show({ kind: 'group', id: groupId }, slot);
    } catch (e) { toastStore.show(`탭 이동 실패: ${err(e)}`); }
  }

  async function placeIntoNew(layout: GroupLayout): Promise<void> {
    const sid = placeSid;
    groupUi.close();
    if (!sid) return;
    try {
      const g = await groupsStore.createGroup(layout);
      await groupsStore.place(sid, g.id, 0);
      groupsStore.show({ kind: 'group', id: g.id }, 0);
      // The moved tab's terminal takes the keyboard as its screen is shown;
      // open the name field after that so typing goes into it.
      await tick();
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      groupUi.startRename(g.id);
    } catch (e) { toastStore.show(`탭 이동 실패: ${err(e)}`); }
  }

  function onPickerKey(e: KeyboardEvent): void {
    if (e.key !== 'Escape') return;
    if (pickGroupId) { e.stopPropagation(); pickGroupId = null; }
    else groupUi.close();
  }

  const pickerStyle = $derived.by(() => {
    if (req?.kind !== 'place' && req?.kind !== 'recent') return '';
    const W = 300;
    const left = Math.max(8, Math.min(req.x, window.innerWidth - W - 8));
    const top = Math.max(8, Math.min(req.y, window.innerHeight - 360));
    // Many groups: the list scrolls inside, "새 그룹으로" stays in view.
    const maxH = Math.max(200, window.innerHeight - top - 8);
    return `left:${left}px;top:${top}px;width:${W}px;max-height:${maxH}px`;
  });
</script>

{#snippet colorRow()}
  {#if menuGroup}
    {@const g = menuGroup}
    <div class="swatch-label">그룹 색</div>
    <div class="swatches" role="group" aria-label={`${g.name} 그룹 색`}>
      {#each GROUP_COLORS as c (c)}
        <button class="swatch" style:background={GROUP_COLOR_HEX[c]} title={GROUP_COLOR_LABELS[c]}
                aria-label={GROUP_COLOR_LABELS[c]} aria-pressed={g.color === c} onclick={(e) => pickColor(e, g.id, c)}></button>
      {/each}
      <button class="swatch none" title="색 없음" aria-label="색 없음" aria-pressed={!g.color}
              onclick={(e) => pickColor(e, g.id, null)}></button>
    </div>
  {/if}
{/snippet}

{#if req && req.kind !== 'place' && req.kind !== 'recent' && req.kind !== 'tab' && items.length > 0}
  <ContextMenu x={req.x} y={req.y} {items} onSelect={(a) => void onSelect(a)} onClose={() => groupUi.close()}
               onKeyboardBack={keyboardToTerminal} extra={req.kind === 'group' ? colorRow : undefined} extraAt={2} />
{/if}

<TabMenu
  variant="group"
  menu={req?.kind === 'tab' ? req : null}
  onMenuClose={() => groupUi.close()}
  onMenuEscape={keyboardToTerminal}
  dims={slotDims}
  restarted={(newId) => groupsStore.showSession(newId)}
  {inGroup}
  onOther={onTabOther}
/>

<!-- 새 미배치 탭: pick the CLI first (no slot CLI applies), no group. -->
<TabLauncher bind:this={looseLauncher} paneTool={null} target={null} measure={measureLone} onEscape={keyboardToTerminal} />

<svelte:window
  onclick={() => { if (isPicker(groupUi.menu?.kind)) groupUi.close(); }}
  onkeydown={(e) => { if (isPicker(groupUi.menu?.kind)) onPickerKey(e); }}
  onblur={() => { if (isPicker(groupUi.menu?.kind)) groupUi.close(); }}
/>

{#if req?.kind === 'recent'}
  <div class="picker" style={pickerStyle} role="dialog" aria-label="최근 그룹 열기" tabindex="-1"
       onclick={(e) => e.stopPropagation()} onkeydown={onPickerKey}>
    <div class="picker-title">어느 그룹을 다시 열까요?</div>
    {#if groupsStore.closedGroups.length === 0}
      <p class="picker-empty">닫은 그룹이 없습니다.</p>
    {/if}
    <div class="picker-list">
      {#each groupsStore.closedGroups as g (g.id)}
        <button class="picker-grow recent-group" onclick={() => void reopenGroup(g.id)}>
          <GroupFolderIcon color={g.color} />
          <span class="recent-text">
            <span class="name">{g.name}</span>
            <span class="recent-meta">{g.layout === 'two' ? '2분할' : '4분할'} · 탭 {closedTabCount(g.id)}개 · {closedAgo(g.closedAt ?? 0, recentNow)}</span>
          </span>
        </button>
      {/each}
    </div>
    <p class="picker-note">탭은 '세션 닫힘' 상태로 돌아옵니다. 탭에서 '다시 열기'를 누르면 대화를 이어서 시작합니다.</p>
  </div>
{/if}

{#if req?.kind === 'place' && placeSid}
  <div class="picker" style={pickerStyle} role="dialog" aria-label="그룹으로 이동" tabindex="-1"
       onclick={(e) => e.stopPropagation()} onkeydown={onPickerKey}>
    {#if !pickGroup}
      <div class="picker-title">어느 그룹으로 옮길까요?</div>
      {#if groupsStore.sorted.length === 0}
        <p class="picker-empty">아직 그룹이 없습니다. 아래에서 새 그룹을 만드세요.</p>
      {/if}
      <div class="picker-list">
        {#each groupsStore.sorted as g (g.id)}
          <button class="picker-grow" onclick={() => (pickGroupId = g.id)}>
            <GroupFolderIcon color={g.color} />
            <span class="name">{g.name}</span>
            {#if isFromGroup(g.id)}<span class="here-tag">지금 그룹</span>{/if}
            <span class="picker-layout">{g.layout === 'two' ? '2분할' : '4분할'} · {usedOf(g.id)}/{slotCount(g.layout)}</span>
            <span class="chev" aria-hidden="true">›</span>
          </button>
        {/each}
      </div>
      <div class="picker-new">
        <button onclick={() => void placeIntoNew('two')}>＋ 새 2분할 그룹으로</button>
        <button onclick={() => void placeIntoNew('four')}>＋ 새 4분할 그룹으로</button>
      </div>
    {:else}
      {@const g = pickGroup}
      {@const row = groupsStore.arrangement.slots.get(g.id) ?? []}
      <div class="picker-step">
        <button class="picker-back" onclick={() => (pickGroupId = null)} aria-label="그룹 목록으로">‹ 그룹 목록</button>
        <span class="picker-gname"><GroupFolderIcon color={g.color} /> {g.name} <span class="picker-layout">{g.layout === 'two' ? '2분할' : '4분할'}</span></span>
      </div>
      <div class="picker-title">어느 영역에 놓을까요?</div>
      <div class="picker-slots" class:four={g.layout === 'four'}>
        {#each Array.from({ length: slotCount(g.layout) }) as _, i}
          {@const occ = row[i] ?? null}
          {@const here = isFromGroup(g.id) && !!placeFrom && 'groupId' in placeFrom && placeFrom.slot === i}
          <button
            class="picker-slot"
            class:empty={!occ}
            disabled={here}
            title={here ? '지금 있는 자리' : occ ? (isFromGroup(g.id) ? `'${label(occ)}' 탭과 자리를 바꿉니다` : `'${label(occ)}' 탭은 미배치로 옮겨집니다`) : '빈 영역'}
            onclick={() => void placeInto(g.id, i)}
          >
            <span class="mark">{SLOT_MARKS[i]}</span>
            {#if occ}
              <span class="dot" style:background={TOOL_COLORS[occ.tool]}></span>
              <span class="name">{here ? '여기' : label(occ)}</span>
            {:else}
              <span class="name dim">빈 영역</span>
            {/if}
          </button>
        {/each}
      </div>
      <p class="picker-note">
        {isFromGroup(g.id) ? '탭이 있는 영역을 고르면 서로 자리를 바꿉니다.' : '탭이 있는 영역을 고르면 그 탭은 닫히지 않고 미배치로 옮겨집니다.'}
      </p>
    {/if}
  </div>
{/if}

{#if confirmShrink}
  <ConfirmModal
    title="2분할로 바꾸기"
    message={`③④ 영역의 탭(${confirmShrink.names.join(', ')})은 닫히지 않고 '미배치 탭'으로 옮겨집니다. 바꿀까요?`}
    confirmLabel="바꾸기"
    onConfirm={async () => {
      const c = confirmShrink;
      confirmShrink = null;
      if (!c) return;
      try { await groupsStore.setLayout(c.id, c.layout); } catch (e) { toastStore.show(`분할 변경 실패: ${err(e)}`); }
    }}
    onCancel={() => (confirmShrink = null)}
  />
{/if}

{#if confirmCloseGroup}
  {@const g = groupsStore.group(confirmCloseGroup)}
  {@const running = groupsStore.runningTabs(confirmCloseGroup)}
  {#if g}
    <ConfirmModal
      title="그룹 닫기"
      message={`'${g.name}' 그룹을 닫습니다. 실행 중인 세션 ${running.length}개가 끝나고(진행 중인 작업은 중단됩니다), 그룹은 + 메뉴의 '최근 그룹 열기…'에서 다시 열 수 있습니다. 탭과 대화는 그대로 남습니다.${running.some(wantsHandoffHint) ? `\n\n${HANDOFF_HINT}` : ''}`}
      confirmLabel="그룹 닫기"
      onConfirm={async () => {
        // Capture before clearing: the {@const}s above re-derive from it.
        const id = confirmCloseGroup;
        confirmCloseGroup = null;
        if (!id) return;
        await closeGroup(id);
      }}
      onCancel={() => (confirmCloseGroup = null)}
    />
  {/if}
{/if}

{#if confirmSuspendGroup}
  {@const g = groupsStore.group(confirmSuspendGroup)}
  {@const n = runningIn(confirmSuspendGroup).length}
  {#if g}
    <ConfirmModal
      title="그룹 세션 닫기"
      message={`'${g.name}' 그룹에서 실행 중인 세션 ${n}개를 닫습니다. 진행 중인 작업은 중단됩니다. 그룹과 탭은 그대로 남고, 탭에서 '다시 열기'를 누르면 대화를 이어서 시작합니다.${runningIn(confirmSuspendGroup).some(wantsHandoffHint) ? `\n\n${HANDOFF_HINT}` : ''}`}
      confirmLabel="세션 닫기"
      onConfirm={async () => {
        // Capture before clearing: the {@const}s above re-derive from it.
        const id = confirmSuspendGroup;
        confirmSuspendGroup = null;
        if (!id) return;
        await suspendGroup(id);
      }}
      onCancel={() => (confirmSuspendGroup = null)}
    />
  {/if}
{/if}

<style>
  .picker {
    position: fixed; z-index: 75; background: #252526; border: 1px solid #454545; border-radius: 6px;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.5); padding: 8px; overflow: auto;
    display: flex; flex-direction: column;
    color: #ddd; font-size: 0.82rem;
  }
  .picker:focus { outline: none; }
  .swatch-label { padding: 2px 10px 4px; color: #999; font-size: 0.75rem; }
  .swatches { display: grid; grid-template-columns: repeat(5, 18px); gap: 7px; padding: 2px 10px 6px; }
  .swatch {
    width: 18px; height: 18px; padding: 0; border-radius: 50%; border: 1px solid rgba(255, 255, 255, 0.18); cursor: pointer;
  }
  .swatch:hover { transform: scale(1.12); }
  .swatch:focus-visible { outline: 2px solid #4080ff; outline-offset: 2px; }
  .swatch[aria-pressed='true'] { box-shadow: 0 0 0 2px #2a2a2a, 0 0 0 3px #e6e6e6; }
  .swatch.none { position: relative; background: #2a2a2a; border-color: #777; }
  .swatch.none::after {
    content: ''; position: absolute; left: 50%; top: 2px; bottom: 2px; width: 1.5px; margin-left: -0.75px;
    background: #c06060; transform: rotate(45deg);
  }
  .picker-title { color: #aaa; margin: 2px 4px 8px; }
  .recent-group { align-items: flex-start; }
  .recent-group :global(.folder) { margin-top: 2px; }
  .recent-text { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1; }
  .picker-grow .recent-text .name { flex: none; }
  .recent-meta { color: #888; font-size: 0.74rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .recent-group:hover .recent-meta, .recent-group:focus-visible .recent-meta { color: #cfe0ff; }
  .picker-empty { margin: 4px; color: #888; }
  .picker > * { flex-shrink: 0; }
  .picker > .picker-list {
    display: flex; flex-direction: column; gap: 2px; margin-bottom: 8px;
    flex: 1 1 auto; min-height: 60px; overflow-y: auto;
  }
  .picker-list > * { flex-shrink: 0; }
  .picker-grow {
    display: flex; align-items: center; gap: 6px; min-width: 0; padding: 6px 8px; border: 0; border-radius: 4px;
    background: none; color: #ddd; cursor: pointer; text-align: left; font-size: 0.82rem;
  }
  .picker-grow:hover, .picker-grow:focus-visible { background: #2b4f8a; color: #fff; outline: none; }
  .picker-grow .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .picker-grow .chev { color: #888; }
  .here-tag { font-size: 0.7rem; color: #9fb7e0; border: 1px solid #3a5a8a; border-radius: 3px; padding: 0 4px; flex-shrink: 0; }
  .picker-step { display: flex; align-items: center; gap: 8px; margin: 0 2px 6px; }
  .picker-back {
    padding: 3px 8px; border: 1px solid #444; border-radius: 4px; background: #2d2d2d; color: #ccc; cursor: pointer; font-size: 0.78rem;
  }
  .picker-back:hover { background: #3a3a3a; color: #fff; }
  .picker-gname { color: #ddd; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .picker-layout { color: #777; font-size: 0.75rem; margin-left: 4px; flex-shrink: 0; }
  .picker-slots { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; margin-top: 4px; }
  .picker-slot { min-height: 34px; }
  .picker-note { margin: 8px 4px 2px; color: #888; font-size: 0.75rem; line-height: 1.5; }
  .picker-slot {
    display: flex; align-items: center; gap: 6px; min-width: 0; padding: 5px 6px;
    background: #2d2d2d; border: 1px solid #3c3c3c; border-radius: 4px; color: #ddd; cursor: pointer; text-align: left;
  }
  .picker-slot:hover:not(:disabled) { background: #2b4f8a; border-color: #3a64a8; color: #fff; }
  .picker-slot:disabled { opacity: 0.55; cursor: default; }
  .picker-slot .mark { color: #999; }
  .picker-slot .dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
  .picker-slot .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .picker-slot .name.dim { color: #777; }
  .picker-new { display: flex; gap: 6px; border-top: 1px solid #3a3a3a; padding-top: 8px; }
  .picker-new button {
    flex: 1; padding: 5px 6px; background: none; border: 1px dashed #555; border-radius: 4px; color: #bbb; cursor: pointer;
  }
  .picker-new button:hover { border-color: #4080ff; color: #fff; }
</style>
