<script lang="ts">
  import { appUpdateStore } from '../stores/appUpdateStore.svelte';
  import { workStateStore } from '../stores/workStateStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { openExternal } from '../openExternal';
  import ConfirmModal from './ConfirmModal.svelte';

  const v = $derived(appUpdateStore.view);
  let asking = $state(false);
  let busy = $state(false);

  const message = $derived.by(() => {
    const lines: string[] = [];
    const n = workStateStore.busyCount;
    if (n > 0) lines.push(`작업 중이거나 답을 기다리는 탭이 ${n}개 있습니다. 지금 진행하면 그 작업이 중단됩니다.`, '');
    lines.push('앱을 닫고 새 버전을 설치한 뒤 다시 켭니다. 열려 있는 탭의 CLI가 모두 끝납니다.');
    return lines.join('\n');
  });

  async function install(): Promise<void> {
    asking = false;
    busy = true;
    try {
      if (await appUpdateStore.install()) return; // the app is quitting
      toastStore.show('업데이트를 시작하지 못했습니다. 앱을 종료했다가 다시 켜 주세요.');
    } catch {
      toastStore.show('업데이트를 시작하지 못했습니다. 앱을 종료했다가 다시 켜 주세요.');
    }
    busy = false;
  }
</script>

{#if v && appUpdateStore.bannerShown}
  <div class="update-banner" class:failed={v.phase === 'failed'} role="status" data-testid="update-banner">
    {#if v.phase === 'failed'}
      <strong>{v.version} 업데이트를 설치하지 못했습니다</strong>
      <span>
        {v.restored
          ? '이전 버전으로 계속 쓸 수 있습니다.'
          : '이전 버전으로 완전히 되돌리지 못했을 수 있습니다. 내려받기 페이지에서 설치 파일을 받아 다시 설치해 주세요.'}
      </span>
    {:else if v.phase === 'page'}
      <strong>새 버전({v.version})이 나왔습니다</strong>
      <span>이 앱은 설치 프로그램으로 설치된 것이 아니어서 직접 내려받아야 합니다.</span>
    {:else}
      <strong>새 버전({v.version})을 설치할 수 있습니다</strong>
      {#if v.onNextStart}<span>지금 하지 않으면 다음에 앱을 켤 때 설치합니다.</span>{/if}
    {/if}
    <span class="actions">
      {#if v.phase !== 'page'}
        <button type="button" class="primary" disabled={busy} onclick={() => (asking = true)}>
          {v.phase === 'failed' ? '다시 시도' : '지금 업데이트'}
        </button>
      {/if}
      <button type="button" onclick={() => openExternal(v.pageUrl)}>
        {v.phase === 'ready' ? '바뀐 내용' : '내려받기 페이지'}
      </button>
      <button type="button" onclick={() => appUpdateStore.closeBanner()}>닫기</button>
    </span>
  </div>
{/if}

{#if asking && v}
  <ConfirmModal
    title={`${v.version} 버전으로 업데이트할까요?`}
    {message}
    confirmLabel="업데이트"
    onConfirm={() => void install()}
    onCancel={() => (asking = false)}
  />
{/if}

<style>
  .update-banner {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px;
    padding: 6px 12px;
    background: #16324f;
    border-bottom: 1px solid #2f6fb0;
    color: #cfe3f7;
    font-size: 0.82rem;
  }
  .update-banner strong { color: #fff; }
  .update-banner.failed { background: #4a3b12; border-bottom-color: #b8860b; color: #f2e3bf; }
  .actions { margin-left: auto; display: inline-flex; gap: 6px; }
  button {
    padding: 1px 10px;
    background: transparent;
    border: 1px solid currentColor;
    border-radius: 3px;
    color: inherit;
    cursor: pointer;
  }
  button.primary { background: #4080ff; border-color: #4080ff; color: #fff; }
  button:disabled { opacity: 0.6; cursor: default; }
</style>
