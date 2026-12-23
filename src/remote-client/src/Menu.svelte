<script lang="ts">
  import { onMount } from 'svelte';
  import * as api from './api';
  import { canInstall, install, installPlace, isStandalone, onInstallChange } from './install';
  import { currentEnv, enablePush, forgetPush, pushCaveat, pushSupport, type PushResult } from './push';
  import type { Me } from './types';

  interface Props {
    me: Me;
    onMe: (me: Me) => void;
    onLoggedOut: () => void;
  }

  let { me, onMe, onLoggedOut }: Props = $props();

  let open = $state(false);
  let busy = $state(false);
  let message = $state<{ text: string; error: boolean } | null>(null);
  let support = $state<PushResult>({ ok: true });
  let installable = $state(canInstall());
  onMount(() => onInstallChange(() => { installable = canInstall(); }));

  async function installApp(): Promise<void> {
    if (busy) return;
    busy = true;
    message = null;
    let accepted = false;
    try { accepted = await install(); } catch { accepted = false; }
    busy = false;
    message = accepted
      ? {
          text: place === 'android'
            ? '설치했습니다. 홈 화면의 AI Explorer 아이콘으로 여세요. 앱에서 연결과 알림 받기를 한 번 더 해야 할 수 있습니다'
            : '설치했습니다. 시작 메뉴나 바탕 화면의 AI Explorer로 여세요. 앱에서 알림 받기를 한 번 더 해야 할 수 있습니다',
          error: false,
        }
      : null;
  }

  // Without the browser's install event (held back, or already installed):
  // where the browser's own install is. Not inside the installed app.
  const place = installPlace(
    typeof navigator === 'undefined' ? '' : navigator.userAgent,
    typeof navigator === 'undefined' ? 0 : (navigator.maxTouchPoints ?? 0),
    typeof window === 'undefined' ? false : window.isSecureContext,
  );
  // Looked at again on every open: an install moves this page into the app window.
  let standalone = $state(typeof window !== 'undefined' && isStandalone());

  const caveat = pushCaveat(typeof navigator === 'undefined' ? '' : navigator.userAgent);

  function openMenu(): void {
    support = pushSupport(currentEnv());
    standalone = isStandalone();
    message = null;
    open = true;
  }

  function toggle(): void {
    if (open) open = false;
    else openMenu();
  }

  async function turnOnPush(): Promise<void> {
    if (busy) return;
    if (!open) openMenu();
    busy = true;
    message = { text: '알림을 등록하는 중…', error: false };
    // enablePush asks for permission before anything else awaits (still inside this tap).
    const r = await enablePush();
    busy = false;
    if (!r.ok) {
      message = { text: r.reason, error: true };
      return;
    }
    message = { text: '이 기기로 알림을 보냅니다. "시험 알림"으로 확인해 보세요', error: false };
    const fresh = await api.getMe();
    onMe(fresh.ok ? fresh.data : { ...me, push: true });
  }

  async function sendTest(): Promise<void> {
    if (busy) return;
    busy = true;
    message = null;
    const r = await api.testPush();
    busy = false;
    message = r.ok
      ? { text: '시험 알림을 보냈습니다. 오지 않으면 휴대폰의 알림 설정을 확인하세요', error: false }
      : { text: r.reason, error: true };
  }

  async function disconnect(): Promise<void> {
    if (busy) return;
    if (!window.confirm('이 기기의 연결을 끊을까요? 다시 쓰려면 PC에서 새 코드를 받아야 합니다.')) return;
    busy = true;
    message = null;
    const r = await api.logout();
    busy = false;
    if (!r.ok && r.kind !== 'unauthorized') {
      message = { text: r.reason, error: true };
      return;
    }
    await forgetPush();
    open = false;
    onLoggedOut();
  }
</script>

<div class="menu">
  {#if !me.push}
    <button type="button" class="push-cta" onclick={turnOnPush} disabled={busy}>알림 받기</button>
  {/if}
  <button type="button" class="more" aria-label="메뉴" aria-expanded={open} onclick={toggle}>⋯</button>

  {#if open}
    <button type="button" class="backdrop" aria-label="메뉴 닫기" onclick={() => (open = false)}></button>
    <div class="panel">
      <p class="who">이 기기: <b>{me.name}</b></p>
      <p class="push-state">알림: {me.push ? '받는 중' : '안 받음'}</p>

      <button type="button" onclick={turnOnPush} disabled={busy || !support.ok}>
        {me.push ? '알림 다시 등록' : '알림 받기'}
      </button>
      {#if !support.ok}
        <p class="why">{support.reason}</p>
      {:else if caveat}
        <p class="why">{caveat}</p>
      {/if}
      <button type="button" onclick={sendTest} disabled={busy}>시험 알림</button>
      {#if installable}
        <button type="button" onclick={installApp} disabled={busy}>앱으로 설치</button>
      {:else if place && !standalone}
        <p class="why">
          앱으로 설치: {place === 'pc'
            ? '주소창 오른쪽의 설치 아이콘이나 브라우저 메뉴의 "앱 설치"'
            : '브라우저 메뉴(⋮)의 "앱 설치" 또는 "홈 화면에 추가"'}
        </p>
      {/if}

      {#if message}
        <p class="message" class:error={message.error} role={message.error ? 'alert' : 'status'}>{message.text}</p>
      {/if}

      <hr />
      <button type="button" class="danger" onclick={disconnect} disabled={busy}>연결 끊기(이 기기 지우기)</button>
    </div>
  {/if}
</div>

<style>
  .menu {
    position: relative;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .push-cta {
    padding: 6px 12px;
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
  }
  .more {
    font-size: 20px;
    line-height: 1;
    padding: 4px 12px 8px;
  }
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 10;
    background: transparent;
    border: 0;
    padding: 0;
    cursor: default;
  }
  .panel {
    position: absolute;
    right: 0;
    top: calc(100% + 6px);
    z-index: 11;
    width: min(300px, calc(100vw - 24px));
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    background: #2b2b2c;
    border: 1px solid var(--line-strong);
    border-radius: 8px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
  }
  p {
    margin: 0;
    line-height: 1.5;
  }
  .who {
    overflow-wrap: anywhere;
  }
  .push-state,
  .why {
    color: var(--muted);
    font-size: 13px;
  }
  .panel button {
    min-height: 40px;
    text-align: left;
    padding: 8px 12px;
  }
  .message {
    font-size: 13px;
  }
  .message.error {
    color: var(--error);
  }
  hr {
    width: 100%;
    border: 0;
    border-top: 1px solid var(--line);
    margin: 4px 0;
  }
  .danger {
    color: #ff8a80;
  }
</style>
