<script lang="ts">
  import { onMount } from 'svelte';
  import { appUpdateStore } from '../stores/appUpdateStore.svelte';

  let { onClose }: { onClose: () => void } = $props();

  type Info = {
    appVersion: string;
    electronVersion: string;
    nodeVersion: string;
    chromeVersion: string;
    platform: string;
    arch: string;
  };
  let info = $state<Info | null>(null);
  let err = $state<string>('');

  const GITHUB_URL = 'https://github.com/Itneun-Lab/ai-explorer';

  onMount(async () => {
    const host = (globalThis as { aiExplorerHost?: { app?: { getInfo(): Promise<Info> } } }).aiExplorerHost;
    if (!host?.app?.getInfo) { err = '앱 정보 가져오기 실패: 브라우저 모드에서는 사용 불가'; return; }
    try { info = await host.app.getInfo(); }
    catch (e) { err = e instanceof Error ? e.message : String(e); }
  });

  function openGithub(): void {
    (globalThis as { aiExplorerHost?: { app?: { openExternal(u: string): Promise<void> } } })
      .aiExplorerHost?.app?.openExternal(GITHUB_URL);
  }

  let checking = $state(false);
  let checked = $state('');
  async function checkUpdate(): Promise<void> {
    checking = true;
    checked = '';
    const r = await appUpdateStore.check().catch(() => 'error' as const);
    checked = r === 'current' ? '최신 버전입니다.'
      : r === 'newer' ? `새 버전 ${appUpdateStore.view?.version ?? ''}이 있습니다. 위쪽 알림에서 업데이트할 수 있습니다.`
      : '새 버전을 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.';
    if (r === 'newer') appUpdateStore.reopenBanner();
    checking = false;
  }

  function onKey(e: KeyboardEvent): void { if (e.key === 'Escape') onClose(); }
</script>

<svelte:window onkeydown={onKey} />

<div class="overlay" onclick={onClose} role="presentation">
  <div class="modal" onclick={(e) => e.stopPropagation()} role="dialog" aria-label="앱 정보">
    <header><h3>AI Explorer</h3></header>
    {#if err}
      <p class="err">{err}</p>
    {:else if !info}
      <p class="muted">불러오는 중…</p>
    {:else}
      <p class="ver">v{info.appVersion}</p>
      <p class="line">Electron {info.electronVersion} · Node {info.nodeVersion} · Chrome {info.chromeVersion}</p>
      <p class="line">{info.platform} ({info.arch})</p>
    {/if}
    {#if appUpdateStore.view}
      <p class="line" role="status">
        {checking ? (appUpdateStore.view.phase === 'downloading' ? '새 버전을 내려받는 중…' : '새 버전 확인 중…') : checked}
      </p>
    {/if}
    <div class="actions">
      {#if appUpdateStore.view}
        <button disabled={checking} onclick={() => void checkUpdate()}>업데이트 확인</button>
      {/if}
      <button onclick={openGithub}>GitHub</button>
      <button class="primary" onclick={onClose}>닫기</button>
    </div>
  </div>
</div>

<style>
  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.55); display: grid; place-items: center; z-index: 60; }
  .modal {
    background: #1e1e1e; color: #ddd; border: 1px solid #3a3a3a; border-radius: 8px;
    padding: 1rem 1.3rem; min-width: 360px; max-width: 480px;
    box-shadow: 0 18px 48px rgba(0,0,0,0.6);
  }
  header { margin-bottom: 0.4rem; }
  h3 { margin: 0; font-size: 1rem; }
  .ver { margin: 0.2rem 0; font-size: 0.95rem; color: #ddd; }
  .line { margin: 0.15rem 0; font-size: 0.82rem; color: #aaa; }
  .muted { color: #888; }
  .err { color: #ff8080; font-size: 0.82rem; }
  .actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 0.9rem; }
  .actions button {
    padding: 0.35rem 0.85rem; border: 1px solid #444; border-radius: 4px;
    background: #2a2a2a; color: #ccc; cursor: pointer; font-size: 0.82rem;
  }
  .actions button:hover { background: #353535; color: #fff; }
  .actions button.primary { background: #4080ff; border-color: #4080ff; color: white; }
  .actions button.primary:hover { background: #4f8fff; }
</style>
