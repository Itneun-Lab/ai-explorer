<script lang="ts">
  import * as api from './api';
  import { guessDeviceName } from './device';

  // `link` is a code from the desktop's QR, already taken out of the address
  // bar by the parent. It fills the field (the user still taps 연결); each new
  // link object refills, otherwise typed input is left alone.
  let { onPaired, link = null }: { onPaired: (name: string) => void; link?: { code: string } | null } = $props();

  // Filled by the effect below, which also runs once on mount.
  let code = $state('');
  $effect.pre(() => {
    if (link) code = link.code;
  });
  let name = $state(guessDeviceName(navigator.userAgent, navigator.maxTouchPoints ?? 0));
  let busy = $state(false);
  let error = $state<string | null>(null);

  const ready = $derived(/^\d{6}$/.test(code) && name.trim().length > 0 && !busy);

  function onCodeInput(e: Event): void {
    const input = e.currentTarget as HTMLInputElement;
    const digits = input.value.replace(/\D/g, '').slice(0, 6);
    input.value = digits;
    code = digits;
  }

  async function submit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (!ready) return;
    busy = true;
    error = null;
    const r = await api.pair(code, name.trim());
    busy = false;
    if (r.ok) onPaired(r.data.name);
    else error = r.reason;
  }
</script>

<main class="pair">
  <h1>AI Explorer 원격</h1>
  <p class="lead">
    PC의 AI Explorer에서 설정 › 원격 웹 › <b>기기 추가</b>를 누르면 6자리 코드가 나옵니다.
    그 코드를 넣고 이 기기의 이름을 정하세요.
  </p>
  <form onsubmit={submit}>
    <label>
      <span>연결 코드</span>
      <input
        class="code"
        name="code"
        value={code}
        oninput={onCodeInput}
        inputmode="numeric"
        autocomplete="one-time-code"
        pattern="[0-9]*"
        maxlength="6"
        placeholder="000000"
        aria-label="연결 코드"
      />
    </label>
    <label>
      <span>기기 이름</span>
      <input name="device" bind:value={name} maxlength="40" autocomplete="off" aria-label="기기 이름" />
    </label>
    {#if error}
      <p class="error" role="alert">{error}</p>
    {/if}
    <button type="submit" disabled={!ready}>{busy ? '연결 중…' : '연결'}</button>
  </form>
</main>

<style>
  .pair {
    max-width: 420px;
    margin: 0 auto;
    padding: 32px 20px;
  }
  h1 {
    font-size: 22px;
    margin: 0 0 12px;
  }
  .lead {
    color: var(--muted);
    line-height: 1.6;
    margin: 0 0 24px;
  }
  form {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  label {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  label span {
    font-size: 14px;
    color: var(--muted);
  }
  input {
    font: inherit;
    font-size: 16px;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--line-strong);
    background: var(--field);
    color: var(--text);
  }
  .code {
    font-family: Consolas, Menlo, monospace;
    font-size: 28px;
    letter-spacing: 0.3em;
    text-align: center;
  }
  .error {
    margin: 0;
    color: var(--error);
    line-height: 1.5;
  }
  button {
    min-height: 48px;
    font-size: 16px;
    font-weight: 600;
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
  }
</style>
