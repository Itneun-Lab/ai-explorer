<script lang="ts">
  import { onDestroy } from 'svelte';
  import GroupRail from './GroupRail.svelte';
  import GroupScreen from './GroupScreen.svelte';
  import GroupSlot from './GroupSlot.svelte';
  import GroupMenus from './GroupMenus.svelte';
  import { groupsStore } from '../stores/groupsStore.svelte';
  import { activityStore } from '../stores/activityStore.svelte';
  import { workStateStore } from '../stores/workStateStore.svelte';
  import { groupUi } from '../groups/groupUi.svelte';
  import { groupDrag } from '../groups/groupDrag.svelte';
  import { shownIds, visibleIds } from '../groups/groupModel';

  /**
   * 세로탭 그룹 screen style: the rail on the left, every screen rendered on
   * the right with only the current one shown. Hidden screens stay mounted
   * (display:none) so switching groups never re-creates terminals — the same
   * reason the pane layout keeps inactive tabs mounted (no log replay).
   */
  const screen = $derived(groupsStore.screen);
  const isGroup = (id: string): boolean => screen?.kind === 'group' && screen.id === id;
  const isTab = (id: string): boolean => screen?.kind === 'tab' && screen.id === id;
  const lone = $derived(groupsStore.arrangement.ungrouped.filter((s) => !groupsStore.parked.has(s.id)));

  // Keep the daemon told what is on screen (idle-suspend spares it, the next
  // launch reopens it) and clear the activity dots of what is now visible.
  // A ✓ / ! mark (and its toast) clears only for a tab that just came on
  // screen, as a tab switch does under 영역별 탭 — not again on every
  // arrangement change (a colour, another tab opening), and never for a slot
  // hidden behind a maximized one. A tab already on screen that finished
  // while the window was away clears when the window is back (workDone.ts).
  let wasShown = new Set<string>();
  $effect(() => {
    groupsStore.reportView();
    for (const id of visibleIds(screen, groupsStore.arrangement)) activityStore.clear(id);
    const now = shownIds(screen, groupsStore.arrangement, groupsStore.maximizedSlot);
    for (const id of now) if (!wasShown.has(id)) workStateStore.markSeen(id);
    wasShown = new Set(now);
  });
  onDestroy(() => { groupsStore.clearView(); groupDrag.end(); });

  function openAddMenu(e: MouseEvent): void {
    e.stopPropagation();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    groupUi.open({ kind: 'add', x: r.left, y: r.bottom + 4 });
  }
</script>

<!-- A drag that ends anywhere (or is cancelled with Esc) clears its state;
     dragend bubbles here from whichever row or header started it. -->
<svelte:window ondragend={() => groupDrag.end()} />

<div class="groups-ws">
  <GroupRail />
  <div class="screens">
    {#each groupsStore.sorted as g (g.id)}
      <div class="screen" class:shown={isGroup(g.id)}>
        <GroupScreen group={g} current={isGroup(g.id)} />
      </div>
    {/each}
    {#each lone as s (s.id)}
      <div class="screen" class:shown={isTab(s.id)}>
        <GroupSlot session={s} groupId={null} layout={null} slot={0} current={isTab(s.id)} />
      </div>
    {/each}
    {#if !screen}
      <div class="screen shown intro">
        <div class="intro-box">
          <p class="intro-title">세로탭 그룹</p>
          <p>그룹 하나가 한 화면입니다. 2분할이나 4분할을 고르면 영역마다 탭이 하나씩 열립니다. 그룹 없이 탭만 열 수도 있습니다.</p>
          <button class="intro-btn" onclick={openAddMenu}>＋ 그룹 · 탭 만들기</button>
        </div>
      </div>
    {/if}
  </div>
</div>

<GroupMenus />

<style>
  .groups-ws { flex: 1; display: flex; min-height: 0; min-width: 0; }
  .screens { flex: 1; display: flex; min-width: 0; min-height: 0; }
  .screen { flex: 1; display: none; min-width: 0; min-height: 0; }
  .screen.shown { display: flex; }
  .intro { align-items: center; justify-content: center; color: #999; }
  .intro-box { max-width: 420px; text-align: center; font-size: 0.88rem; line-height: 1.6; }
  .intro-title { color: #ddd; font-size: 1rem; margin: 0 0 6px; }
  .intro-btn {
    margin-top: 10px; padding: 7px 16px; border-radius: 4px; border: 1px solid #3a64a8; background: #2b4f8a; color: #fff; cursor: pointer;
  }
  .intro-btn:hover { background: #3361a8; }
</style>
