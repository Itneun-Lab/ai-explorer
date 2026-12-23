<script lang="ts">
  import { onMount } from 'svelte';
  import {
    canInstall, closeInstallBar, install, installBarClosed, installedThisVisit, installPlace, isStandalone, onInstallChange,
    onStandaloneChange,
  } from './install';

  /**
   * A bar offering to install the page as an app, shown on first sight (the
   * pairing screen and the tab list). The browser's own dialog needs a tap,
   * so the bar holds the button; without the browser's install event it
   * says where the browser's own install is. Closed once, it stays closed
   * on this browser (the ⋯ menu still offers it). Never in the installed app.
   */
  const place = installPlace(
    typeof navigator === 'undefined' ? '' : navigator.userAgent,
    typeof navigator === 'undefined' ? 0 : (navigator.maxTouchPoints ?? 0),
    typeof window === 'undefined' ? false : window.isSecureContext,
  );
  // Not fixed at mount: after an install the browser moves this page into
  // the app window, where the bar (even its 설치했습니다) has no place.
  let standalone = $state(typeof window !== 'undefined' && isStandalone());

  let installable = $state(canInstall());
  let installed = $state(installedThisVisit());
  let closed = $state(installBarClosed());
  let busy = $state(false);
  let done = $state(false);

  onMount(() => {
    const offInstall = onInstallChange(() => {
      installable = canInstall();
      installed = installedThisVisit();
    });
    const offMode = onStandaloneChange(() => { standalone = isStandalone(); });
    return () => { offInstall(); offMode(); };
  });

  const pc = $derived(place !== 'android');
  const visible = $derived(!standalone && !closed && (done || (!installed && (installable || place !== null))));

  async function installApp(): Promise<void> {
    if (busy) return;
    busy = true;
    let accepted = false;
    try { accepted = await install(); } catch { accepted = false; }
    busy = false;
    if (accepted) done = true;
  }

  function close(): void {
    closeInstallBar();
    closed = true;
  }
</script>

{#if visible}
  <div class="install-bar" role="region" aria-label="앱으로 설치">
    <img src="/icon-192.png" alt="" width="32" height="32" />
    <p class="text">
      {#if done}
        설치했습니다. {pc ? '시작 메뉴나 바탕 화면의 AI Explorer로 여세요' : '홈 화면의 AI Explorer 아이콘으로 여세요'}
      {:else if installable}
        <b>앱으로 설치</b>해 {pc ? '창 하나로' : '홈 화면에서'} 바로 여세요
      {:else if pc}
        <b>앱으로 설치</b>: 주소창 오른쪽의 설치 아이콘이나 브라우저 메뉴(⋮ 또는 ⋯)의 "앱 설치"를 누르세요
      {:else}
        <b>앱으로 설치</b>: 브라우저 메뉴(⋮)에서 "앱 설치" 또는 "홈 화면에 추가"를 누르세요
      {/if}
    </p>
    {#if installable && !done}
      <button type="button" class="go" onclick={installApp} disabled={busy}>설치</button>
    {/if}
    <button type="button" class="close" aria-label="설치 안내 닫기" onclick={close}>✕</button>
  </div>
{/if}

<style>
  .install-bar {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px 8px 12px;
    background: #1f2f45;
    border-bottom: 1px solid #2f4a6e;
  }
  img {
    flex-shrink: 0;
    border-radius: 6px;
  }
  .text {
    flex: 1;
    min-width: 0;
    margin: 0;
    font-size: 13px;
    line-height: 1.45;
  }
  .go {
    flex-shrink: 0;
    padding: 6px 14px;
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
  }
  .close {
    flex-shrink: 0;
    padding: 4px 8px;
    background: transparent;
    border-color: transparent;
    color: var(--muted);
  }
</style>
