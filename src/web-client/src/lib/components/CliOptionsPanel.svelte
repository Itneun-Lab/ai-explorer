<script lang="ts">
  import type { CliOptionTool } from '../api/types';
  import { TOOL_COLORS, TOOL_LABELS } from '../constants';
  import {
    EXTRA_ARGS_BAD, KOREAN_CAPABLE, YOLO_CAPABLE, type LocalCliOptions,
  } from '../cliOptions';
  import StatusLinePreset from './StatusLinePreset.svelte';
  import { settingsStore } from '../stores/settingsStore.svelte';

  /**
   * Settings → CLI 설정: per-CLI launch options plus the CLI 상태 신호 switch.
   * Nothing is saved here: the edit state is bound to Settings, which commits
   * it on 적용 (see ../cliOptions for the seed/build functions).
   */
  let { options = $bindable(), signals = $bindable(), tab = $bindable(), tabs }: {
    options: LocalCliOptions;
    /** CLI 상태 신호 사용: the CLIs report their own state (not per CLI). */
    signals: boolean;
    /** Which CLI's options are shown in the inner tab strip. */
    tab: CliOptionTool;
    /** Option tabs shown (decided once by Settings, see cliOptionTabs). */
    tabs: readonly CliOptionTool[];
  } = $props();
</script>

<section>
  <h4>CLI 실행 옵션 <span class="tag">새 탭부터</span></h4>
  <p class="desc">CLI별로 탭을 열 때 붙는 옵션입니다</p>
</section>
<div class="cli-set-tabs" role="tablist" aria-label="CLI 선택">
  {#each tabs as t (t)}
    <button
      class="cli-set-tab"
      class:active={tab === t}
      role="tab"
      aria-selected={tab === t}
      style:--tc={TOOL_COLORS[t]}
      onclick={() => (tab = t)}
    >
      <span class="dot"></span>
      {TOOL_LABELS[t]}
      {#if options[t].yolo}<span class="yolo-badge" title="YOLO 모드 켜짐">YOLO</span>{/if}
      {#if EXTRA_ARGS_BAD.test(options[t].extraArgs)}<span class="warn" title="추가 실행 인자 오류">!</span>{/if}
    </button>
  {/each}
</div>
<section class="cli-opt-card" role="tabpanel" style:--tc={TOOL_COLORS[tab]}>
    {#if YOLO_CAPABLE.includes(tab)}
      <label class="toggle-label">
        <span class="toggle-track danger-track" class:on={options[tab].yolo}>
          <input
            class="sr-only"
            type="checkbox"
            checked={options[tab].yolo}
            onchange={(e) => (options[tab].yolo = (e.target as HTMLInputElement).checked)}
          />
          <span class="toggle-thumb"></span>
        </span>
        <span class="toggle-text" class:on={options[tab].yolo}>YOLO 모드</span>
      </label>
      <p class="hint" class:danger={options[tab].yolo}>
        {options[tab].yolo
          ? '⚠ 모든 명령이 확인 없이 실행됩니다. 신뢰할 수 있는 환경에서만 켜세요.'
          : '켜면 명령 실행 확인을 건너뜁니다'}
      </p>
    {/if}
    {#if tab === 'codex'}
      <label class="toggle-label">
        <span class="toggle-track" class:on={options.codex.noDaemon}>
          <input
            class="sr-only"
            type="checkbox"
            checked={options.codex.noDaemon}
            onchange={(e) => (options.codex.noDaemon = (e.target as HTMLInputElement).checked)}
          />
          <span class="toggle-thumb"></span>
        </span>
        <span class="toggle-text">공유 서버 없이 실행 <code>--no-daemon</code></span>
      </label>
      <p class="hint">관리자 권한으로 실행할 때 필요합니다</p>
    {/if}
    {#if KOREAN_CAPABLE.includes(tab)}
      <label class="toggle-label">
        <span class="toggle-track" class:on={options[tab].korean}>
          <input
            class="sr-only"
            type="checkbox"
            data-testid="cli-korean"
            checked={options[tab].korean}
            onchange={(e) => (options[tab].korean = (e.target as HTMLInputElement).checked)}
          />
          <span class="toggle-thumb"></span>
        </span>
        <span class="toggle-text">한국어로 답하기</span>
      </label>
      <p class="hint">
        {tab === 'claude'
          ? '새로 열거나 다시 연 탭부터. 답을 한국어로 하라고 알리고, 대화 요약 뒤에도 다시 알립니다.'
          : '새로 열거나 다시 연 탭부터. Codex 설정의 developer_instructions가 있으면 이 값이 대신합니다.'}
      </p>
    {/if}
    <label class="lbl-inline field-label" for={`cli-extra-${tab}`}>추가 실행 인자</label>
    <input
      id={`cli-extra-${tab}`}
      class="extra-args"
      class:invalid={EXTRA_ARGS_BAD.test(options[tab].extraArgs)}
      bind:value={options[tab].extraArgs}
      placeholder="예: --model 모델이름"
      spellcheck="false"
      autocomplete="off"
    />
    {#if EXTRA_ARGS_BAD.test(options[tab].extraArgs)}
      <p class="error">&amp; | &lt; &gt; ^ 문자와 줄바꿈은 사용할 수 없습니다.</p>
    {/if}
    {#if tab === 'claude' || tab === 'codex' || tab === 'agy'}
      <StatusLinePreset tool={tab} />
    {/if}
</section>
<section class="cli-opt-card">
  <label class="toggle-label">
    <span class="toggle-track" class:on={signals}>
      <input
        class="sr-only"
        type="checkbox"
        data-testid="cli-signals"
        checked={signals}
        onchange={(e) => (signals = (e.target as HTMLInputElement).checked)}
      />
      <span class="toggle-thumb"></span>
    </span>
    <span class="toggle-text">CLI 상태 신호 사용</span>
  </label>
  <p class="hint">
    새로 열거나 다시 연 탭부터. Claude·Codex·Antigravity가 작업 시작과 끝을 앱에 직접 알려 주어, 완료 표시가 더 정확해집니다. 끄면 화면 글자로 짐작합니다.
  </p>
  {#if signals && settingsStore.cliSignalsMissing}
    <p class="hint danger" data-testid="cli-signals-missing">
      지금은 동작하지 않습니다: 신호를 전달하는 프로그램(aie-signal.exe)이 없어 화면 글자로 짐작하고 있습니다.
      백신 프로그램이 격리했을 수 있습니다. 백신의 격리 목록에서 복원하거나 앱을 다시 설치하세요.
    </p>
  {/if}
</section>

<style>
  h4 {
    display: flex; align-items: center; gap: 0.5rem;
    margin: 0 0 0.3rem 0; font-size: 0.84rem; font-weight: 600; color: #e0e0e0;
  }
  .desc { margin: 0 0 0.55rem 0; font-size: 0.78rem; color: #8e8e8e; line-height: 1.45; }
  section { padding: 0.85rem 0; border-top: 1px solid #2a2a2a; }
  section:first-of-type { border-top: 0; }
  .hint { margin: 0.2rem 0 0.75rem 2.8rem; font-size: 0.76rem; color: #858585; line-height: 1.45; }
  .hint:last-child { margin-bottom: 0; }
  .hint.danger { color: #ff6b6b; }
  .tag {
    flex-shrink: 0; font-size: 0.66rem; font-weight: 500; color: #8fb3d9;
    border: 1px solid #34506b; border-radius: 3px; padding: 0 5px; line-height: 1.5;
  }
  .error { color: #ff6060; font-size: 0.75rem; margin: 4px 0; }
  .lbl-inline { font-size: 0.8rem; color: #aaa; }
  .field-label { margin-top: 0.4rem; }

  /* ─── Toggle ────────────────────────────────────────────────────────── */
  .toggle-label {
    display: flex; align-items: center; gap: 0.55rem; cursor: pointer; user-select: none;
  }
  .toggle-track {
    position: relative; display: inline-block;
    width: 36px; height: 20px; flex-shrink: 0;
    background: #444; border-radius: 10px;
    transition: background 0.2s;
  }
  .toggle-track.on { background: #4080ff; }
  .toggle-thumb {
    position: absolute; top: 2px; left: 2px;
    width: 16px; height: 16px; background: #fff;
    border-radius: 50%; transition: left 0.2s;
    pointer-events: none;
  }
  .toggle-track.on .toggle-thumb { left: 18px; }
  .sr-only {
    position: absolute; width: 1px; height: 1px;
    padding: 0; margin: -1px; overflow: hidden;
    clip: rect(0,0,0,0); white-space: nowrap; border: 0;
  }
  .toggle-text { font-size: 0.84rem; color: #ddd; }
  .toggle-text code { font-family: Consolas, 'Cascadia Mono', monospace; font-size: 0.76rem; color: #999; margin-left: 0.3rem; }

  /* ─── CLI 설정 cards + YOLO danger styling ──────────────────────────── */
  .cli-set-tabs {
    display: flex; flex-wrap: wrap; gap: 2px;
    border-bottom: 1px solid #3a3a3a; margin: 0.5rem 0 0;
  }
  .cli-set-tab {
    display: inline-flex; align-items: center; gap: 6px;
    background: transparent; border: none; border-bottom: 2px solid transparent;
    margin-bottom: -1px; padding: 6px 11px; color: #999; cursor: pointer;
    font-size: 0.78rem; border-radius: 4px 4px 0 0;
  }
  .cli-set-tab:hover { color: #ddd; background: #262626; }
  .cli-set-tab .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--tc); flex-shrink: 0; }
  .cli-set-tab.active {
    color: var(--tc); border-bottom-color: var(--tc); background: #262626; font-weight: 600;
  }
  .cli-set-tab .warn { color: #ffa067; font-weight: 700; font-size: 0.72rem; }
  .yolo-badge {
    font-size: 0.6rem; font-weight: 700; color: #fff; background: #cc2222;
    border-radius: 3px; padding: 1px 4px; letter-spacing: 0.4px; line-height: 1.3;
  }
  .cli-opt-card {
    display: flex; flex-direction: column; gap: 0.2rem;
    border-left: 3px solid var(--tc); padding-left: 0.9rem;
    border-top: none; margin-top: 0; padding-top: 0.9rem;
  }
  .extra-args {
    padding: 0.35rem 0.45rem; background: #2a2a2a; border: 1px solid #444;
    color: #ddd; border-radius: 4px; font-size: 0.8rem;
    font-family: Consolas, 'Cascadia Mono', monospace;
  }
  .extra-args:focus { outline: none; border-color: #4080ff; }
  .extra-args.invalid { border-color: #cc2222; }
  .danger-track { background: #4a1212; }
  .danger-track.on { background: #cc2222; }
  .toggle-text.on { color: #ff8080; font-weight: 600; }
</style>
