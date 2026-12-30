<script lang="ts">
  import { standbyOfferStore as offers } from '../stores/standbyOfferStore.svelte';
  import { sessionsStore } from '../stores/sessionsStore.svelte';
  import { settingsStore } from '../stores/settingsStore.svelte';
  import { TOOL_COLORS, TOOL_LABELS } from '../constants';
  import { agoText } from '../standbyView';
  import { HANDOFF_HINT } from '../tabActions';

  /**
   * 세션 닫기 제안 (세션 닫는 방식 확인 후): the idle tabs the daemon would
   * have closed, each with 보기 and 세션 닫기. Sits under the title bar, out
   * of the prompt's way, and never takes the keyboard: a press anywhere on
   * it keeps focus in the terminal (no mid-composition blur of the IME
   * proxy). Ignored, it just stays; nothing is applied on its own.
   * `top` (px from the window's top) puts it below the notice banners, so it
   * never covers their buttons.
   */
  let { top = 40 }: { top?: number } = $props();

  let now = $state(Date.now());
  $effect(() => {
    const t = setInterval(() => { now = Date.now(); }, 30_000);
    return () => clearInterval(t);
  });

  const rows = $derived(offers.shown.flatMap((o) => {
    const s = sessionsStore.sessions.find((x) => x.id === o.id);
    return s ? [{ o, s }] : [];
  }));

  function keepFocus(e: MouseEvent): void {
    e.preventDefault();
  }
</script>

{#if rows.length > 0}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <section
    class="card"
    aria-label="세션 닫기 제안"
    style:top="{top}px"
    style:max-height="calc(100vh - {top + 16}px)"
    onmousedown={keepFocus}
  >
    <header>
      <strong>세션 닫기 제안</strong>
      <button
        class="x"
        aria-label="제안 지우기"
        title="제안 지우기: 이 탭들은 다시 작업을 마칠 때까지 제안하지 않습니다"
        onclick={() => offers.dismissAll()}
      >×</button>
    </header>
    <p class="desc">
      작업을 마치고 {settingsStore.idleSuspendMinutes}분 넘게 쉬고 있는 탭입니다. 세션을 닫으면 CLI를 끝내 메모리를
      비우고, 다시 열면 같은 대화로 이어집니다.
    </p>
    <p class="desc hint">{HANDOFF_HINT}</p>
    <ul>
      {#each rows as { o, s } (o.id)}
        {@const busy = offers.busy.has(o.id)}
        {@const viewing = offers.viewing?.id === o.id}
        <li class:viewing>
          <span class="dot" style:background={TOOL_COLORS[s.tool]}></span>
          <span class="name" title={s.cwd ?? ''}>{s.tabLabel ?? TOOL_LABELS[s.tool]}</span>
          <span class="meta">{TOOL_LABELS[s.tool]} · {agoText(now - o.since)} 끝남</span>
          <span class="btns">
            {#if viewing}
              <button
                disabled={busy}
                title="원래 보던 탭으로 돌아갑니다. 이 탭은 다시 작업을 마칠 때까지 제안하지 않습니다"
                onclick={() => offers.dismiss(o.id)}
              >돌아가기</button>
            {:else}
              <button disabled={busy} title="이 탭을 보여 줍니다" onclick={() => offers.view(o.id)}>보기</button>
            {/if}
            <button class="primary" disabled={busy} onclick={() => offers.accept(o.id)}>세션 닫기</button>
          </span>
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  .card {
    /* top and max-height come from `top`. Many offers: the list scrolls,
       every button stays reachable. */
    position: fixed; right: 12px; z-index: 44;
    width: min(400px, calc(100vw - 24px));
    display: flex; flex-direction: column;
    background: #262b33; color: #dde3ea;
    border: 1px solid #3d4a5c; border-left: 3px solid #6a9bd8; border-radius: 6px;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
    padding: 8px 10px 9px; font-size: 0.8rem;
    user-select: none;
  }
  header { display: flex; align-items: center; gap: 8px; }
  header strong { flex: 1; font-size: 0.82rem; color: #fff; }
  .x {
    background: none; border: 0; color: #9aa6b4; font-size: 1.05rem; line-height: 1;
    padding: 0 4px; cursor: pointer;
  }
  .x:hover { color: #fff; }
  .desc { margin: 4px 0 6px; color: #a9b4c0; font-size: 0.74rem; line-height: 1.45; }
  .desc.hint { margin-top: -2px; color: #d9c08a; }
  ul {
    list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px;
    flex: 1 1 auto; min-height: 0; overflow-y: auto;
  }
  li {
    display: grid; grid-template-columns: auto 1fr auto; grid-template-rows: auto auto;
    column-gap: 7px; align-items: center;
    padding: 5px 6px; border-radius: 4px; background: #2e3440;
  }
  li.viewing { outline: 1px solid #6a9bd8; }
  .dot { grid-row: 1; width: 7px; height: 7px; border-radius: 50%; }
  .name { grid-row: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #eef2f6; }
  .meta { grid-row: 2; grid-column: 2; color: #8e9aa8; font-size: 0.72rem; }
  .btns { grid-row: 1 / span 2; grid-column: 3; display: inline-flex; gap: 5px; }
  .btns button {
    background: #3a4250; color: #dde3ea; border: 1px solid #4b5566; border-radius: 4px;
    font-size: 0.74rem; padding: 3px 9px; cursor: pointer; white-space: nowrap;
  }
  .btns button:hover:not(:disabled) { background: #444d5d; }
  .btns button.primary { background: #3b6fc4; border-color: #3b6fc4; color: #fff; }
  .btns button.primary:hover:not(:disabled) { background: #3263b3; }
  .btns button:disabled { opacity: 0.5; cursor: default; }
</style>
