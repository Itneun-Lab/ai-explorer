<script lang="ts">
  import { onMount } from 'svelte';
  import * as api from './api';
  import InstallBar from './InstallBar.svelte';
  import Menu from './Menu.svelte';
  import Pair from './Pair.svelte';
  import TabList from './TabList.svelte';
  import TabView, { type ViewMode } from './TabView.svelte';
  import { TabsFeed } from './tabsFeed';
  import { clearPairHash, pairCodeFromHash, parseRoute, type Route } from './route';
  import type { Me, RemoteTab } from './types';

  type Phase = 'loading' | 'unpaired' | 'paired' | 'offline';

  const WIDE_QUERY = '(min-width: 900px)';
  const RETRY_MS = 3_000;

  let phase = $state<Phase>('loading');
  let offlineReason = $state('');
  let me = $state<Me | null>(null);
  let tabs = $state<RemoteTab[]>([]);
  let tabsLoaded = $state(false);
  let connected = $state(true);
  /**
   * Pairing code from a desktop QR link (`#/pair/<code>`). Taken out of the
   * address bar at once (never left there while loading/offline); a fresh
   * object per link so the same code scanned again still refills Pair.
   */
  function takeLinkCode(): { code: string } | null {
    const code = pairCodeFromHash(location.hash);
    if (code === null) return null;
    clearPairHash();
    return { code };
  }
  let linkCode = $state<{ code: string } | null>(takeLinkCode());
  let route = $state<Route>(parseRoute(location.hash));
  let wide = $state(matchWide());
  /** The user's 글/원본 choice for this visit; null = by width (narrow → 글). */
  let chosenMode = $state<ViewMode | null>(null);

  const mode = $derived<ViewMode>(chosenMode ?? (wide ? 'raw' : 'text'));
  const selectedId = $derived(route.kind === 'tab' ? route.id : null);
  const current = $derived(selectedId === null ? null : (tabs.find((t) => t.id === selectedId) ?? null));

  let feed: TabsFeed | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The tab was opened from the list in this page, so "back" can pop history. */
  let openedFromList = false;

  function matchWide(): boolean {
    if (typeof window.matchMedia === 'function') return window.matchMedia(WIDE_QUERY).matches;
    return window.innerWidth >= 900;
  }

  async function boot(): Promise<void> {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    const r = await api.getMe();
    if (r.ok) {
      // Already paired but opened from a pairing QR: the code is of no use.
      linkCode = null;
      me = r.data;
      phase = 'paired';
      startFeed();
      return;
    }
    if (r.kind === 'unauthorized') {
      phase = 'unpaired';
      return;
    }
    offlineReason = r.reason;
    phase = 'offline';
    retryTimer = setTimeout(() => { void boot(); }, RETRY_MS);
  }

  function startFeed(): void {
    stopFeed();
    tabsLoaded = false;
    connected = true;
    const f = new TabsFeed({
      url: api.wsUrl('/api/events'),
      onTabs: (list) => {
        tabs = list;
        tabsLoaded = true;
      },
      onConnected: (c) => { connected = c; },
      checkAuth: async () => {
        const r = await api.getMe();
        if (r.ok) me = r.data;
        return r.ok || r.kind !== 'unauthorized';
      },
    });
    feed = f;
    f.start();
    // The socket sends the list on connect; this only fills the screen sooner.
    void api.getTabs().then((r) => {
      if (r.ok && feed === f && !tabsLoaded) {
        tabs = r.data;
        tabsLoaded = true;
      }
    });
  }

  function stopFeed(): void {
    feed?.stop();
    feed = null;
  }

  function toPairing(): void {
    stopFeed();
    me = null;
    tabs = [];
    tabsLoaded = false;
    phase = 'unpaired';
  }

  async function refetchTabs(): Promise<void> {
    const r = await api.getTabs();
    if (r.ok) {
      tabs = r.data;
      tabsLoaded = true;
    }
  }

  function back(): void {
    if (openedFromList) {
      openedFromList = false;
      history.back();
      return;
    }
    // Opened straight from a notification or a link: nothing to go back to.
    history.replaceState(null, '', '#/');
    route = { kind: 'list' };
  }

  onMount(() => {
    const offUnauthorized = api.onUnauthorized(() => {
      if (phase !== 'unpaired') toPairing();
    });

    const onHash = (): void => {
      const link = takeLinkCode();
      if (link !== null) {
        // Paired users have no use for it; otherwise Pair refills.
        linkCode = phase === 'paired' ? null : link;
        route = parseRoute(location.hash);
        return;
      }
      const next = parseRoute(location.hash);
      openedFromList = route.kind === 'list' && next.kind === 'tab';
      route = next;
    };
    window.addEventListener('hashchange', onHash);

    const mq = typeof window.matchMedia === 'function' ? window.matchMedia(WIDE_QUERY) : null;
    const onWidth = (): void => { wide = matchWide(); };
    mq?.addEventListener('change', onWidth);

    const onVisible = (): void => {
      if (document.visibilityState === 'visible') feed?.poke();
    };
    document.addEventListener('visibilitychange', onVisible);
    // The network is back: do not wait out the (longer) retry delay.
    const onOnline = (): void => { feed?.poke(); };
    window.addEventListener('online', onOnline);

    // A notification click on an already open page (service worker → page).
    const onSwMessage = (e: MessageEvent): void => {
      const data = e.data as { t?: unknown; url?: unknown } | null;
      if (data?.t !== 'open' || typeof data.url !== 'string') return;
      const url = new URL(data.url, location.href);
      if (url.origin === location.origin) location.hash = url.hash || '#/';
    };
    navigator.serviceWorker?.addEventListener('message', onSwMessage);

    void boot();

    return () => {
      offUnauthorized();
      window.removeEventListener('hashchange', onHash);
      mq?.removeEventListener('change', onWidth);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      navigator.serviceWorker?.removeEventListener('message', onSwMessage);
      if (retryTimer) clearTimeout(retryTimer);
      stopFeed();
    };
  });
</script>

{#if phase === 'loading'}
  <div class="center"><p class="muted">연결하는 중…</p></div>
{:else if phase === 'unpaired'}
  <InstallBar />
  <div class="scroll">
    <Pair link={linkCode} onPaired={() => { void boot(); }} />
  </div>
{:else if phase === 'offline'}
  <div class="center">
    <p>{offlineReason}</p>
    <p class="muted">잠시 뒤 다시 연결합니다.</p>
    <button type="button" onclick={() => { void boot(); }}>지금 다시 시도</button>
  </div>
{:else if me}
  <div class="shell" class:wide>
    {#if wide || route.kind === 'list'}
      <aside class="side">
        <header class="bar">
          <span class="app">AI Explorer</span>
          <Menu {me} onMe={(m) => { me = m; }} onLoggedOut={toPairing} />
        </header>
        <InstallBar />
        {#if !connected}
          <p class="drop" role="status">연결 끊김 · 다시 연결 중</p>
        {/if}
        <TabList {tabs} loaded={tabsLoaded} {selectedId} />
      </aside>
    {/if}

    {#if wide || route.kind === 'tab'}
      <section class="main">
        {#if current}
          {#key current.id}
            <TabView
              tab={current}
              {wide}
              {mode}
              onMode={(m) => { chosenMode = m; }}
              onBack={back}
              onEnded={() => { void refetchTabs(); }}
            />
          {/key}
        {:else if route.kind === 'tab'}
          <div class="placeholder">
            {#if !wide}
              <button type="button" onclick={back}>‹ 목록</button>
            {/if}
            <p class="muted">{tabsLoaded ? '이 탭은 더 이상 없습니다' : '탭을 불러오는 중…'}</p>
          </div>
        {:else}
          <div class="placeholder"><p class="muted">왼쪽 목록에서 탭을 고르세요</p></div>
        {/if}
      </section>
    {/if}
  </div>
{/if}

<style>
  :global(:root) {
    --bg: #1e1e1e;
    --panel: #252526;
    --field: #1b1b1c;
    --line: #333;
    --line-strong: #4a4a4a;
    --text: #e8e8e8;
    --muted: #9a9a9a;
    --accent: #3b7ddd;
    --warn: #e0b060;
    --input: #ffb86b;
    --error: #ff8a80;
    color-scheme: dark;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Noto Sans KR', 'Malgun Gothic', sans-serif;
    font-size: 15px;
    background: var(--bg);
    color: var(--text);
    -webkit-text-size-adjust: 100%;
    /* Korean wraps between words, not inside them; long tokens still break. */
    word-break: keep-all;
    overflow-wrap: anywhere;
  }
  :global(*) {
    box-sizing: border-box;
  }
  :global(html),
  :global(body) {
    margin: 0;
    height: 100%;
    overflow: hidden;
    background: var(--bg);
  }
  :global(#app) {
    height: 100vh;
    height: 100dvh;
    display: flex;
    flex-direction: column;
    padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  }
  :global(button) {
    font: inherit;
    font-size: 15px;
    color: var(--text);
    background: #333;
    border: 1px solid var(--line-strong);
    border-radius: 6px;
    padding: 8px 12px;
    cursor: pointer;
    touch-action: manipulation;
  }
  :global(button:disabled) {
    opacity: 0.45;
    cursor: default;
  }
  :global(button:not(:disabled):active) {
    filter: brightness(1.2);
  }

  .center {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 24px;
    text-align: center;
    line-height: 1.6;
  }
  .center p {
    margin: 0;
  }
  .scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
  }
  .muted {
    color: var(--muted);
  }

  .shell {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .side {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    background: var(--panel);
  }
  .shell.wide .side {
    flex: 0 0 300px;
    border-right: 1px solid var(--line);
  }
  .bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px 8px 14px;
    min-height: 48px;
    border-bottom: 1px solid var(--line);
  }
  .app {
    font-weight: 600;
  }
  .drop {
    margin: 0;
    padding: 6px 14px;
    font-size: 13px;
    color: var(--warn);
    border-bottom: 1px solid var(--line);
  }
  .main {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: var(--bg);
  }
  .placeholder {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 24px;
  }
</style>
