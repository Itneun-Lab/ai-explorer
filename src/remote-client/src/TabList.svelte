<script lang="ts">
  import Badge from './Badge.svelte';
  import { tabHref } from './route';
  import { onDestroy } from 'svelte';
  import { sectionsOf } from './tabState';
  import type { RemoteTab } from './types';
  import { workTimeLabel } from './workTime';

  interface Props {
    tabs: RemoteTab[];
    /** The first list has arrived. */
    loaded: boolean;
    selectedId: string | null;
  }

  let { tabs, loaded, selectedId }: Props = $props();

  const sections = $derived(sectionsOf(tabs));
  const grouped = $derived(sections.some((s) => s.key !== ''));

  /** The clock the relative times are read against; one timer for the list. */
  let now = $state(Date.now());
  const timer = setInterval(() => { now = Date.now(); }, 30_000);
  // Timers are throttled while the phone sleeps: re-read the clock when new
  // tabs arrive and when the page comes back to the foreground.
  $effect.pre(() => {
    void tabs;
    now = Date.now();
  });
  const onVisible = (): void => {
    if (document.visibilityState === 'visible') now = Date.now();
  };
  document.addEventListener('visibilitychange', onVisible);
  onDestroy(() => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisible);
  });
</script>

<nav class="list" aria-label="탭 목록">
  {#if !loaded}
    <p class="empty">탭 목록을 불러오는 중…</p>
  {:else if tabs.length === 0}
    <p class="empty">열린 탭이 없습니다</p>
  {:else}
    {#each sections as s (s.key)}
      <section>
        {#if s.key !== ''}
          <h2>{s.name || '이름 없는 그룹'}</h2>
        {:else if grouped}
          <h2>그룹 없음</h2>
        {/if}
        <ul>
          {#each s.tabs as t (t.id)}
            {@const when = workTimeLabel(t.state, t.workAt, now)}
            <li>
              <a
                href={tabHref(t.id)}
                class:selected={t.id === selectedId}
                aria-current={t.id === selectedId ? 'page' : undefined}
              >
                <span class="text">
                  <span class="name">{t.name}</span>
                  <span class="meta">{when ? `${t.tool} · ${when}` : t.tool}</span>
                </span>
                <Badge state={t.state} />
              </a>
            </li>
          {/each}
        </ul>
      </section>
    {/each}
  {/if}
</nav>

<style>
  .list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 4px 0 12px;
  }
  .empty {
    color: var(--muted);
    padding: 16px;
    margin: 0;
  }
  section + section {
    margin-top: 6px;
  }
  h2 {
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
    margin: 10px 14px 4px;
    letter-spacing: 0.02em;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  a {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 48px;
    padding: 8px 14px;
    color: var(--text);
    text-decoration: none;
    border-left: 3px solid transparent;
  }
  a:hover {
    background: #2a2d2e;
  }
  a.selected {
    background: #37373d;
    border-left-color: var(--accent);
  }
  .text {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .name,
  .meta {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .meta {
    color: var(--muted);
    font-size: 12px;
  }
</style>
