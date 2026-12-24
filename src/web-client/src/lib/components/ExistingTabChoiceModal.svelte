<script lang="ts">
  import { onMount } from 'svelte';
  import { HttpClient } from '../api/httpClient';
  import type { ClaudeNewConversation } from '../api/types';

  /**
   * 같은 폴더·같은 CLI 탭이 이미 열려 있을 때 (claude만): 기존 탭으로 이동할지,
   * 새 대화로 하나 더 열지. 기본은 이동(Enter). Esc·바깥 클릭은 취소.
   * 하나 더 열기는 데몬이 새 claude 탭에 대화 번호를 붙일 수 있을 때만
   * (창이 열릴 때 물어봄 — 버전을 알기 전에는 no): 아니면 단추를 막고 이유를 적는다.
   */
  let { name, onGoTo, onNew, onCancel }: {
    /** The open tab's name. */
    name: string;
    onGoTo: () => void;
    onNew: () => void;
    onCancel: () => void;
  } = $props();

  type Why = NonNullable<ClaudeNewConversation['reason']> | 'unknown';
  /** null while the daemon is asked. */
  let answer = $state<{ available: boolean; reason: Why | null } | null>(null);
  let goBtn: HTMLButtonElement | undefined = $state(undefined);
  let modalEl: HTMLDivElement | undefined = $state(undefined);

  /** The daemon may not know claude's version yet when the window opens (it
   *  finds out in the background): while it says 'version', ask again — every
   *  RETRY_MS, RETRIES times at most — and stop when the window closes. */
  const RETRY_MS = 1500;
  const RETRIES = 3;

  onMount(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let retries = 0;
    const ask = (): void => {
      new HttpClient().getClaudeNewConversation()
        .then((r) => {
          if (!alive) return;
          answer = r;
          if (!r.available && r.reason === 'version' && retries < RETRIES) {
            retries += 1;
            timer = setTimeout(ask, RETRY_MS);
          }
        })
        .catch(() => { if (alive) answer = { available: false, reason: 'unknown' }; });
    };
    ask();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  });
  $effect(() => { goBtn?.focus(); });

  const REASONS: Record<Why, string> = {
    version: 'Claude 버전을 아직 확인하지 못했거나 너무 낮아 새 대화로 열 수 없습니다.',
    'own-flags': 'CLI 설정에서 Claude가 대화를 직접 고르도록 해 두어 새 대화로 열 수 없습니다.',
    unknown: 'Claude 상태를 확인하지 못해 새 대화로 열 수 없습니다.',
  };
  const canNew = $derived(answer?.available === true);
  const reason = $derived(answer && !answer.available ? REASONS[answer.reason ?? 'unknown'] : null);

  /** Esc cancels wherever the focus is and reaches nothing behind (the terminal,
   *  the 새 탭 menu): capture phase, as 모델 고르기 does. Enter with the focus
   *  outside the buttons (lost to the page) is still the default, 이동. */
  function onWindowKey(e: KeyboardEvent): void {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    } else if (e.key === 'Enter' && !modalEl?.contains(document.activeElement)) {
      e.preventDefault();
      e.stopPropagation();
      onGoTo();
    }
  }

  /** Tab stays between the buttons (a disabled one is skipped). */
  function onModalKey(e: KeyboardEvent): void {
    e.stopPropagation(); // the terminal behind must not see keys
    if (e.key !== 'Tab' || !modalEl) return;
    const buttons = [...modalEl.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (!first || !last) return;
    const at = document.activeElement;
    if (e.shiftKey && at === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
  }

  /** A click on the backdrop cancels, but not when the press began inside the
   *  window (selecting text and letting go outside is not a click on it). */
  let downOnBackdrop: boolean | null = null;
  function onBackdropClick(e: MouseEvent): void {
    // The click ends here: the 새 탭 menu this may come from closes on a click anywhere else.
    e.stopPropagation();
    const began = downOnBackdrop !== false;
    downOnBackdrop = null;
    if (began && e.target === e.currentTarget) onCancel();
  }
</script>

<svelte:window onkeydowncapture={onWindowKey} />

<div class="overlay" onmousedown={(e) => { downOnBackdrop = e.target === e.currentTarget; }} onclick={onBackdropClick} role="presentation">
  <div
    class="modal" role="dialog" aria-modal="true" aria-labelledby="twin-title" aria-describedby={reason ? 'twin-reason' : undefined}
    tabindex="-1" bind:this={modalEl} onkeydown={onModalKey}
  >
    <h3 id="twin-title">'{name}'이(가) 이미 열려 있습니다.</h3>
    {#if reason}<p id="twin-reason" class="reason">{reason}</p>{/if}
    <div class="actions">
      <button class="primary" bind:this={goBtn} onclick={onGoTo}>기존 탭으로 이동</button>
      <button onclick={onNew} disabled={!canNew}>새 대화로 하나 더 열기</button>
    </div>
  </div>
</div>

<style>
  /* Above the 새 탭 menu (60), as 모델 고르기 (80). */
  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.65); display: grid; place-items: center; z-index: 80; }
  .modal { background: #2a2a2a; color: #ddd; padding: 1.25rem 1.5rem; border-radius: 8px; width: min(440px, 92vw); }
  .modal:focus { outline: none; }
  h3 { margin: 0 0 0.9rem 0; font-size: 1rem; font-weight: 600; overflow-wrap: anywhere; line-height: 1.4; }
  .reason { margin: -0.4rem 0 0.9rem 0; font-size: 0.78rem; color: #e0a040; line-height: 1.45; }
  .actions { display: flex; gap: 8px; justify-content: flex-end; }
  button { padding: 0.4rem 0.9rem; border: 0; border-radius: 4px; cursor: pointer; background: #3a3a3a; color: #ddd; }
  button.primary { background: #4080ff; color: white; }
  button:disabled { opacity: 0.45; cursor: default; }
  button:focus-visible { outline: 2px solid #8fb3e8; outline-offset: 2px; }
</style>
