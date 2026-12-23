<script lang="ts">
  import { onMount } from 'svelte';
  import { HttpError } from '../api/httpClient';
  import { deleteRemoteDevice, getRemote, getRemoteTailscale, newRemoteCode, putRemote } from '../api/remote';
  import type { RemoteDeviceView, RemoteStatus, RemoteTailscale } from '../api/types';
  import { toastStore } from '../stores/toastStore.svelte';
  import ConfirmModal from './ConfirmModal.svelte';
  import QrCode from './QrCode.svelte';

  /**
   * Settings › 원격 웹: switch the remote web server on/off, change its port,
   * hand out a 6-digit pairing code and manage the registered devices. Every
   * control saves right away (separately from the dialog's 적용 button).
   * `dialogOpen` lets Settings leave Escape to the confirm dialogs.
   */
  let { dialogOpen = $bindable(false) }: { dialogOpen?: boolean } = $props();

  const MIN_PORT = 1024;
  const MAX_PORT = 65535;
  const REFRESH_MS = 3000;

  let status = $state<RemoteStatus | null>(null);
  let busy = $state(false);
  let reqError = $state('');
  let portText = $state('');
  let confirmOn = $state(false);
  let deleting = $state<RemoteDeviceView | null>(null);
  let now = $state(Date.now());
  let toggleEl = $state<HTMLInputElement | null>(null);

  $effect(() => { dialogOpen = confirmOn || deleting !== null; });

  const port = $derived(/^\d+$/.test(portText.trim()) ? Number(portText.trim()) : NaN);
  const portValid = $derived(Number.isInteger(port) && port >= MIN_PORT && port <= MAX_PORT);
  const remaining = $derived(status?.code ? Math.max(0, Math.ceil((status.code.expiresAt - now) / 1000)) : 0);

  function take(next: RemoteStatus): void {
    status = next;
    portText = String(next.port);
    now = Date.now();
    reqError = '';
  }

  /** Bumped by every user action (run): a look (refresh) that started before
   *  one must not put back what the action changed. */
  let actions = 0;
  /** A look is under way (a slow one must not pile up more). */
  let looking = false;

  /** One request at a time; a failure becomes a short line, never a throw. */
  async function run(call: () => Promise<RemoteStatus>): Promise<boolean> {
    actions++;
    busy = true;
    try {
      take(await call());
      return true;
    } catch (err) {
      reqError = err instanceof HttpError ? `요청이 실패했습니다 (${err.status})` : '요청이 실패했습니다';
      return false;
    } finally {
      busy = false;
      if (toggleEl) toggleEl.checked = status?.enabled ?? false;
    }
  }

  /** What the read-only Tailscale lookup found; null = not looked yet / the lookup failed. */
  let ts = $state<RemoteTailscale | null>(null);
  let tsBusy = $state(false);
  /** Bumped by every lookup: only the newest one's answer is kept. */
  let tsSeq = 0;

  /** Spawns the Tailscale CLI in the daemon: on open, on 다시 확인 and after a
   *  port change, never from the poll. A newer lookup supersedes an older one. */
  async function lookup(): Promise<void> {
    const mine = ++tsSeq;
    tsBusy = true;
    try {
      const next = await getRemoteTailscale();
      if (mine === tsSeq) ts = next;
    } catch {
      if (mine === tsSeq) ts = null;
    } finally {
      if (mine === tsSeq) tsBusy = false;
    }
  }

  async function changePort(): Promise<void> {
    const wanted = port;
    if (await run(() => putRemote({ port: wanted }))) void lookup();
  }

  onMount(() => {
    void run(getRemote);
    void lookup();
  });

  const tsUp = $derived(ts !== null && ts.found && ts.running);
  const address = $derived(tsUp ? (ts?.address ?? null) : null);
  const mark = (ok: boolean | null): string => (ok === null ? '?' : ok ? '✓' : '✗');
  const certMark = $derived(tsUp ? mark(ts!.certs) : '?');
  const serveMark = $derived(tsUp ? mark(ts!.serveOk) : '?');
  const addrMark = $derived(address ? '✓' : '?');

  // A code is on screen until it is used (the daemon drops it) or runs out.
  // A boolean, so the effects below don't restart on every look.
  const codeShown = $derived(remaining > 0);

  // The code's clock only ticks while a code is shown.
  $effect(() => {
    if (!codeShown) return;
    const timer = setInterval(() => { now = Date.now(); }, 1000);
    return () => clearInterval(timer);
  });

  // While a code is shown, look again every few seconds: once a device uses
  // it, the code goes and the new device shows up without reopening.
  $effect(() => {
    if (!codeShown) return;
    const poll = setInterval(() => { void refresh(); }, REFRESH_MS);
    return () => clearInterval(poll);
  });

  /** A quiet re-read: no busy state, and a port being typed stays. One at a
   *  time; its answer is dropped if a user action started meanwhile. A
   *  failure changes nothing (the next look or the user's next action tells). */
  async function refresh(): Promise<void> {
    if (busy || looking) return;
    looking = true;
    const at = actions;
    try {
      const next = await getRemote();
      if (!busy && at === actions) { status = next; now = Date.now(); }
    } catch { /* see above */ } finally {
      looking = false;
    }
  }

  function onToggle(e: Event): void {
    const el = e.currentTarget as HTMLInputElement;
    if (el.checked) {
      el.checked = false; // stays off until the dialog is confirmed
      confirmOn = true;
    } else {
      void run(() => putRemote({ enabled: false }));
    }
  }

  function confirmTurnOn(): void {
    confirmOn = false;
    void run(() => putRemote({ enabled: true }));
  }

  function confirmDelete(): void {
    const d = deleting;
    deleting = null;
    if (d) void run(() => deleteRemoteDevice(d.id));
  }

  const clock = (s: number): string => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  const day = (ms: number): string => new Date(ms).toLocaleDateString('ko-KR');
  const dayTime = (ms: number): string => new Date(ms).toLocaleString('ko-KR');

  async function copyText(text: string, done: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      toastStore.show(done);
    } catch {
      toastStore.show('복사하지 못했습니다');
    }
  }
  const copyCommand = (): Promise<void> => (status ? copyText(status.serveCommand, '명령을 복사했습니다') : Promise.resolve());
  const copyAddress = (): Promise<void> => (address ? copyText(address, '주소를 복사했습니다') : Promise.resolve());
</script>

<div class="remote">
  <section class="head">
    <h4>원격 웹</h4>
    <p class="desc">
      Tailscale 안의 등록한 기기(휴대폰 등)에서 이 PC의 탭을 보고 Claude·Codex 탭에 입력합니다.
    </p>
  </section>

  {#if reqError}<p class="err req-error">{reqError}</p>{/if}

  {#if status}
    <div class="card">
      <label class="switch">
        <input type="checkbox" bind:this={toggleEl} checked={status.enabled} disabled={busy} onchange={onToggle} />
        <span>원격 웹 사용</span>
      </label>
      <p class="status" class:error={!!status.error} class:ok={!status.error && status.listening}>
        {#if status.error}{status.error}
        {:else if status.listening}듣는 중 (127.0.0.1:{status.port})
        {:else}꺼짐{/if}
      </p>

      <div class="row">
        <span class="label">포트</span>
        <input type="text" inputmode="numeric" bind:value={portText} disabled={busy} aria-label="포트" />
        <button onclick={changePort} disabled={busy || !portValid}>바꾸기</button>
        {#if !portValid}<span class="err">{MIN_PORT}~{MAX_PORT}</span>{/if}
      </div>
    </div>

    {#if status.listening}
      <div class="card">
        <div class="row">
          <span class="label">기기</span>
          <button onclick={() => run(newRemoteCode)} disabled={busy}>기기 추가</button>
        </div>

        {#if status.code && remaining > 0}
          <div class="pair">
            <div class="code">{status.code.code}</div>
            <div class="left">{clock(remaining)}</div>
            <p class="hint">휴대폰에서 원격 웹 주소를 열고 이 코드를 넣으세요</p>
            {#if address}
              <QrCode text={`${address}/#/pair/${status.code.code}`} label="연결 코드가 담긴 QR" />
              <p class="hint">휴대폰 카메라로 찍으면 코드가 채워집니다</p>
            {/if}
          </div>
        {/if}

        {#if status.devices.length}
          <ul class="devices">
            {#each status.devices as d (d.id)}
              <li class="device">
                <span class="name">{d.name}</span>
                <span class="meta">등록일 {day(d.createdAt)}</span>
                <span class="meta">마지막 접속 {d.lastSeenAt === null ? '없음' : dayTime(d.lastSeenAt)}</span>
                <span class="meta">알림 {d.push ? '켜짐' : '꺼짐'}</span>
                <button onclick={() => (deleting = d)} disabled={busy}>지우기</button>
              </li>
            {/each}
          </ul>
        {:else}
          <p class="hint">등록한 기기가 없습니다.</p>
        {/if}
      </div>
    {/if}

    <div class="card guide">
      <div class="row">
        <span class="gtitle">휴대폰 연결 방법</span>
        <button onclick={lookup} disabled={tsBusy}>다시 확인</button>
      </div>
      {#if ts && !ts.found}
        <p class="warn tsline">Tailscale을 찾지 못했습니다. 설치하고 로그인한 뒤 다시 확인을 누르세요</p>
      {:else if ts && !ts.running}
        <p class="warn tsline">Tailscale이 꺼져 있거나 로그인되지 않았습니다</p>
      {/if}
      <ol class="steps">
        <li data-step="1">
          <span class="mark" class:good={certMark === '✓'} class:bad={certMark === '✗'}>{certMark}</span>
          <div class="body"><span>Tailscale 관리 화면 › DNS에서 HTTPS 인증서 켜기</span></div>
        </li>
        <li data-step="2">
          <span class="mark" class:good={serveMark === '✓'} class:bad={serveMark === '✗'}>{serveMark}</span>
          <div class="body">
            <span>이 PC에서 명령 한 번 실행</span>
            <div class="row">
              <code class="cmd">{status.serveCommand}</code>
              <button onclick={copyCommand}>복사</button>
            </div>
            {#if tsUp && ts?.serveOther}
              <span class="warn serve-other">Tailscale serve가 다른 포트를 가리킵니다. 위 명령으로 바꾸세요</span>
            {/if}
          </div>
        </li>
        <li data-step="3">
          <span class="mark" class:good={addrMark === '✓'}>{addrMark}</span>
          <div class="body">
            <span>휴대폰에서 주소 열기 → 기기 추가로 연결</span>
            {#if address}
              <div class="row">
                <code class="cmd address">{address}</code>
                <button onclick={copyAddress}>주소 복사</button>
              </div>
              {#if status.listening}
                <QrCode text={address} label="원격 웹 주소 QR" />
              {/if}
            {/if}
          </div>
        </li>
      </ol>
      <p class="hint">
        iPhone은 Safari에서 공유 › 홈 화면에 추가한 뒤 그 아이콘으로 열어야 알림을 받습니다. 홈 화면에 먼저 추가하고, 그 아이콘으로 연 뒤 연결하세요.
      </p>
    </div>
  {/if}
</div>

{#if confirmOn}
  <ConfirmModal
    title="원격 웹 켜기"
    message="Tailscale 안의 등록한 기기에서 이 PC의 탭을 보고 Claude·Codex 탭에 입력할 수 있습니다. 켤까요?"
    confirmLabel="켜기"
    onConfirm={confirmTurnOn}
    onCancel={() => (confirmOn = false)}
  />
{/if}

{#if deleting}
  <ConfirmModal
    title="기기 지우기"
    message={`${deleting.name} 기기의 연결을 끊고 목록에서 지울까요?`}
    confirmLabel="지우기"
    onConfirm={confirmDelete}
    onCancel={() => (deleting = null)}
  />
{/if}

<style>
  .remote { display: flex; flex-direction: column; gap: 0.7rem; padding-bottom: 1rem; }
  .head { padding: 0.85rem 0 0; }
  h4 { margin: 0 0 0.3rem 0; font-size: 0.84rem; font-weight: 600; color: #e0e0e0; }
  .desc { margin: 0; font-size: 0.78rem; color: #8e8e8e; line-height: 1.5; }

  .card {
    display: flex; flex-direction: column; gap: 0.45rem;
    background: #222; border: 1px solid #333; border-radius: 6px; padding: 0.7rem 0.85rem;
  }
  .switch { display: flex; align-items: center; gap: 8px; font-size: 0.8rem; color: #ddd; cursor: pointer; }
  .status { margin: 0; font-size: 0.76rem; color: #999; }
  .status.ok { color: #81c784; }
  .status.error { color: #ff8a80; }

  .row { display: flex; align-items: center; gap: 8px; min-height: 26px; }
  .label { width: 36px; flex-shrink: 0; font-size: 0.78rem; color: #ccc; }
  input[type='text'] {
    width: 80px; background: #1e1e1e; color: #ddd; border: 1px solid #444;
    border-radius: 4px; padding: 3px 6px; font-size: 0.78rem;
  }
  button {
    flex-shrink: 0; background: #333; color: #ddd; border: 1px solid #444;
    border-radius: 4px; font-size: 0.76rem; padding: 3px 10px; cursor: pointer;
  }
  button:hover:not(:disabled) { background: #3d3d3d; }
  button:disabled { opacity: 0.5; cursor: default; }

  .pair { display: flex; flex-direction: column; align-items: center; gap: 0.2rem; padding: 0.4rem 0; }
  .code { font-family: Consolas, 'Cascadia Mono', monospace; font-size: 2rem; letter-spacing: 0.3em; color: #fff; }
  .left { font-size: 0.8rem; color: #f0b25a; }

  .devices { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .device { display: flex; align-items: center; gap: 12px; font-size: 0.76rem; color: #999; }
  .device .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #ddd; }
  .meta { flex-shrink: 0; }

  .cmd {
    flex: 1; min-width: 0; overflow-x: auto; white-space: nowrap; background: #1e1e1e; border-radius: 4px;
    padding: 4px 8px; font-family: Consolas, 'Cascadia Mono', monospace; font-size: 0.74rem; color: #bbb;
  }
  .gtitle { flex: 1; font-size: 0.78rem; color: #ccc; }
  .steps { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.55rem; }
  .steps li { display: flex; gap: 8px; align-items: flex-start; font-size: 0.78rem; color: #ccc; }
  .mark { width: 1.1rem; flex-shrink: 0; text-align: center; color: #858585; }
  .mark.good { color: #81c784; }
  .mark.bad { color: #ff8a80; }
  .body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 0.3rem; }
  .warn { margin: 0; font-size: 0.76rem; color: #f0b25a; }
  .hint { margin: 0; font-size: 0.76rem; color: #858585; line-height: 1.5; }
  .err { margin: 0; font-size: 0.76rem; color: #ff8a80; }
</style>
