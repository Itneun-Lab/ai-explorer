<script lang="ts">
  import { linkPromptStore } from '../stores/linkPromptStore.svelte';
  import { onEscRelease } from '../escRelease';

  /** 터미널 링크를 누르면 묻는 창. Mounted while linkPromptStore.pending is set.
   *  Enter opens, Esc or a click outside cancels, the keyboard goes back to the
   *  terminal. The address is shown whole: the text on screen can differ from it. */
  const url = linkPromptStore.pending?.url ?? '';
  let openBtn: HTMLButtonElement | undefined = $state(undefined);
  let modalEl: HTMLDivElement | undefined = $state(undefined);
  $effect(() => { openBtn?.focus(); });

  /** Capture phase: neither key may reach the terminal behind (an Esc in
   *  claude stops its work, an Enter would submit). A held Enter's repeats
   *  don't answer. */
  function onWindowKey(e: KeyboardEvent): void {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      linkPromptStore.answer(false, onEscRelease);
    } else if (e.key === 'Enter' && (e.repeat || !modalEl?.contains(document.activeElement))) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) linkPromptStore.answer(true);
    }
  }

  /** Tab stays between the two buttons. */
  function onModalKey(e: KeyboardEvent): void {
    e.stopPropagation();
    if (e.key !== 'Tab' || !modalEl) return;
    const [first, last] = modalEl.querySelectorAll<HTMLButtonElement>('button');
    if (!first || !last) return;
    e.preventDefault();
    (document.activeElement === first ? last : first).focus();
  }

  /** A press that began inside the window (selecting the address) and ended
   *  outside is not a click on the backdrop. */
  let downOnBackdrop: boolean | null = null;
  function onBackdropClick(e: MouseEvent): void {
    const began = downOnBackdrop !== false;
    downOnBackdrop = null;
    if (began && e.target === e.currentTarget) linkPromptStore.answer(false);
  }
</script>

<svelte:window onkeydowncapture={onWindowKey} />

<div class="overlay" onmousedown={(e) => { downOnBackdrop = e.target === e.currentTarget; }} onclick={onBackdropClick} role="presentation">
  <div
    class="modal" role="dialog" aria-modal="true" aria-labelledby="open-link-title" aria-describedby="open-link-url"
    tabindex="-1" bind:this={modalEl} onkeydown={onModalKey}
  >
    <h3 id="open-link-title">브라우저에서 이 링크를 열까요?</h3>
    <p id="open-link-url" class="url">{url}</p>
    <div class="actions">
      <button class="primary" bind:this={openBtn} onclick={() => linkPromptStore.answer(true)}>열기</button>
      <button onclick={() => linkPromptStore.answer(false)}>취소</button>
    </div>
  </div>
</div>

<style>
  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.65); display: grid; place-items: center; z-index: 80; }
  .modal { background: #2a2a2a; color: #ddd; padding: 1.25rem 1.5rem; border-radius: 8px; width: min(480px, 92vw); }
  .modal:focus { outline: none; }
  h3 { margin: 0 0 0.6rem 0; font-size: 1rem; font-weight: 600; line-height: 1.4; }
  .url {
    margin: 0 0 1rem 0; color: #bbb; font-size: 0.85rem; line-height: 1.45;
    overflow-wrap: anywhere; max-height: 40vh; overflow-y: auto; user-select: text;
  }
  .actions { display: flex; gap: 8px; justify-content: flex-end; }
  button { padding: 0.4rem 0.9rem; border: 0; border-radius: 4px; cursor: pointer; background: #3a3a3a; color: #ddd; }
  button.primary { background: #4080ff; color: white; }
  button:focus-visible { outline: 2px solid #8fb3e8; outline-offset: 2px; }
</style>
