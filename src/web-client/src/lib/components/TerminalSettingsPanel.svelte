<script lang="ts">
  import type { IdleSuspendMode } from '../api/types';
  import { DEFAULT_TERMINAL_FONT_FAMILY } from '../terminal/appearance';

  /**
   * Settings → 터미널. Nothing is saved here: every field is bound to the edit
   * state in Settings, which commits it all on 적용.
   */
  let {
    lineHeight = $bindable(),
    fontFamily = $bindable(),
    cursorBlink = $bindable(),
    workDoneNotify = $bindable(),
    idleSuspendEnabled = $bindable(),
    idleSuspendVisible = $bindable(),
    idleSuspendMinutes = $bindable(),
    idleSuspendMode = $bindable(),
  }: {
    lineHeight: number;
    fontFamily: string;
    cursorBlink: boolean;
    workDoneNotify: boolean;
    idleSuspendEnabled: boolean;
    /** 보고 있는 탭도 대기. */
    idleSuspendVisible: boolean;
    idleSuspendMinutes: number;
    /** 대기 전환 방식. */
    idleSuspendMode: IdleSuspendMode;
  } = $props();
</script>

<section>
  <h4>글꼴 <span class="tag">새 탭부터</span></h4>
  <div class="field-grid">
    <label class="lbl-inline" for="term-line-height">줄 간격</label>
    <div class="field-row">
      <input id="term-line-height" class="num" type="number" min="0.8" max="2" step="0.05" bind:value={lineHeight} />
      <span class="unit">배</span>
    </div>
    <label class="lbl-inline" for="term-font-family">글꼴 이름</label>
    <div class="field-row">
      <input
        id="term-font-family"
        class="text"
        type="text"
        placeholder={DEFAULT_TERMINAL_FONT_FAMILY}
        bind:value={fontFamily}
      />
    </div>
  </div>
  <p class="hint flush">비우면 Consolas · 쉼표로 여러 개 지정 (예: D2Coding, Consolas)</p>
</section>

<section>
  <h4>동작</h4>
  <label class="toggle-label">
    <span class="toggle-track" class:on={cursorBlink}>
      <input
        class="sr-only"
        type="checkbox"
        checked={cursorBlink}
        onchange={(e) => (cursorBlink = (e.target as HTMLInputElement).checked)}
      />
      <span class="toggle-thumb"></span>
    </span>
    <span class="toggle-text">커서 깜빡임</span>
    <span class="tag">새 탭부터</span>
  </label>
  <p class="hint">끄면 CLI 스피너 주변의 커서 흔들림이 줄어듭니다</p>

  <label class="toggle-label">
    <span class="toggle-track" class:on={workDoneNotify}>
      <input
        class="sr-only"
        type="checkbox"
        checked={workDoneNotify}
        onchange={(e) => (workDoneNotify = (e.target as HTMLInputElement).checked)}
      />
      <span class="toggle-thumb"></span>
    </span>
    <span class="toggle-text">작업 완료 알림</span>
  </label>
  <p class="hint">
    Claude·Codex 탭이 작업을 마치거나 승인·선택을 기다릴 때, 창이나 그 탭을 보고 있지 않으면
    Windows 알림을 띄웁니다. 탭의 ✓·! 표시는 끄더라도 보입니다.
    Claude가 백그라운드 작업을 남기고 멈추면 그 작업이 끝난 뒤에 알립니다(개발 서버는 제외).
  </p>

  <label class="toggle-label">
    <span class="toggle-track" class:on={idleSuspendEnabled}>
      <input
        class="sr-only"
        type="checkbox"
        checked={idleSuspendEnabled}
        onchange={(e) => (idleSuspendEnabled = (e.target as HTMLInputElement).checked)}
      />
      <span class="toggle-thumb"></span>
    </span>
    <span class="toggle-text">유휴 탭 자동 종료</span>
  </label>
  <p class="hint">
    쉬는 탭을 종료해 메모리를 회수합니다.
  </p>
  <p class="hint">
    Claude·Codex 탭은 그 탭의 대화를 알고 있으면, 작업을 마친 뒤 이 시간이 지나고 작업이 띄운
    프로세스(개발 서버 등)가 남아 있지 않을 때 <strong>대기</strong>로 바꿉니다. 작업 중이거나
    승인·선택을 기다리는 탭, 마지막 입력 뒤 이 시간이 지나지 않은 탭은 그대로 둡니다. 대기 탭은 마지막
    화면을 흐리게 보이고, 앱을 다시 켜도 자동으로 열지 않으며, 키를 누르면 그 탭의 대화로 이어서 시작합니다.
    {idleSuspendEnabled
      ? '보고 있는 탭도 대기로 바꿀지는 아래에서 고릅니다.'
      : '켜면 보고 있는 탭도 대기로 바꿀지 고를 수 있습니다.'}
  </p>
  <p class="hint">
    그 밖의 탭(Antigravity 탭, 대화를 아직 모르는 탭 등)은 가려진 채 출력 없이 이 시간이 지나면
    종료하고, 클릭하면 대화를 이어 복원합니다. 보고 있는 동안에는 종료하지 않습니다.
  </p>
  <p class="hint">
    탭 표시가 청록 동그라미(출력 없이 백그라운드에서 실행 중)인 탭은 어느 경우에도 종료하지 않습니다.
    Claude의 백그라운드 에이전트, CLI가 띄운 서버, Antigravity 하단의 실행 중인 작업이 그 예입니다.
  </p>
  {#if idleSuspendEnabled}
    <div class="field-row indent">
      <label class="lbl-inline" for="idle-suspend-min">유휴 판정 시간</label>
      <input
        id="idle-suspend-min"
        class="num"
        type="number"
        min="1"
        max="1440"
        step="1"
        bind:value={idleSuspendMinutes}
      />
      <span class="unit">분</span>
    </div>
    <label class="toggle-label sub-toggle">
      <span class="toggle-track" class:on={idleSuspendVisible}>
        <input
          class="sr-only"
          type="checkbox"
          checked={idleSuspendVisible}
          onchange={(e) => (idleSuspendVisible = (e.target as HTMLInputElement).checked)}
        />
        <span class="toggle-thumb"></span>
      </span>
      <span class="toggle-text">보고 있는 탭도 대기</span>
    </label>
    <p class="hint sub-hint">
      {idleSuspendVisible
        ? '화면에 보이는 Claude·Codex 탭도 같은 조건이면 대기로 바꿉니다. 흐린 마지막 화면에서 키를 누르면 이어집니다.'
        : '화면에 보이는 탭은 대기로 바꾸지 않습니다. 다른 탭에 가려졌거나 다른 그룹 화면에 있는 탭만 바꿉니다.'}
    </p>
    <div class="standby-mode">
      <span class="lbl-inline">대기 전환 방식</span>
      <div class="mode-grid">
        <button class:active={idleSuspendMode === 'auto'} onclick={() => (idleSuspendMode = 'auto')}>
          <strong>자동</strong>
          <span>조건이 차면 바로 대기로 바꿉니다</span>
        </button>
        <button class:active={idleSuspendMode === 'confirm'} onclick={() => (idleSuspendMode = 'confirm')}>
          <strong>확인 후</strong>
          <span>제안만 띄우고, 대기 적용을 눌러야 바꿉니다</span>
        </button>
      </div>
      <p class="hint">
        {idleSuspendMode === 'confirm'
          ? '조건이 찬 Claude·Codex 탭을 창 오른쪽 위 "대기 전환 제안"에 띄웁니다. 보기로 그 탭을 확인한 뒤 대기 적용이나 돌아가기(원래 보던 탭으로)를 누르세요. 그냥 두면 제안만 남고 저절로 바뀌지 않습니다. 닫거나 돌아가기를 누른 탭은 다시 작업을 마칠 때까지 제안하지 않습니다. 그 밖의 탭(Antigravity 탭 등) 종료는 이 설정과 관계없이 자동입니다.'
          : 'Claude·Codex 탭은 조건이 차면 묻지 않고 대기로 바꿉니다.'}
      </p>
    </div>
  {/if}
</section>

<style>
  h4 {
    display: flex; align-items: center; gap: 0.5rem;
    margin: 0 0 0.3rem 0; font-size: 0.84rem; font-weight: 600; color: #e0e0e0;
  }
  section { padding: 0.85rem 0; border-top: 1px solid #2a2a2a; }
  section:first-of-type { border-top: 0; }
  /* One-line explanation under a toggle, aligned with its label text. */
  .hint { margin: 0.2rem 0 0.75rem 2.8rem; font-size: 0.76rem; color: #858585; line-height: 1.45; }
  .hint:last-child { margin-bottom: 0; }
  .hint.flush { margin-left: 0; }
  .hint.sub-hint { margin-left: 5.6rem; }
  /* "새 탭부터" etc. — when a change takes effect, as a small label instead
     of a repeated sentence. */
  .tag {
    flex-shrink: 0; font-size: 0.66rem; font-weight: 500; color: #8fb3d9;
    border: 1px solid #34506b; border-radius: 3px; padding: 0 5px; line-height: 1.5;
  }
  .lbl-inline { font-size: 0.8rem; color: #aaa; }

  /* Inputs sized to what they hold, not stretched across the dialog. */
  .field-row { display: flex; align-items: center; gap: 0.5rem; margin-top: 0.55rem; }
  .field-row.indent { margin: 0 0 0.25rem 2.8rem; }
  .toggle-label.sub-toggle { margin: 0.55rem 0 0 2.8rem; }
  .standby-mode { margin: 0.7rem 0 0 2.8rem; display: flex; flex-direction: column; gap: 0.35rem; }
  .standby-mode .hint { margin: 0; }
  .field-row input {
    padding: 0.3rem 0.5rem;
    background: #2a2a2a; border: 1px solid #444; color: #ddd;
    border-radius: 4px; font-size: 0.82rem;
    font-family: Consolas, 'Cascadia Mono', monospace;
  }
  .field-row input.num { width: 88px; }
  .field-row input.text { width: 300px; max-width: 100%; }
  .field-row input:focus { outline: none; border-color: #4080ff; }
  .field-row .unit { font-size: 0.78rem; color: #888; }
  .field-grid {
    display: grid; grid-template-columns: auto 1fr; gap: 0.45rem 0.9rem;
    align-items: center; margin-bottom: 0.4rem;
  }
  .field-grid .field-row { margin-top: 0; }

  /* ─── Standby mode buttons ──────────────────────────────────────────── */
  .mode-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .mode-grid button {
    padding: 0.55rem 0.7rem; background: #2a2a2a; color: #ddd;
    border: 1px solid #444; border-radius: 4px; cursor: pointer;
    display: flex; flex-direction: column; align-items: flex-start; gap: 3px;
    text-align: left;
  }
  .mode-grid button strong { font-size: 0.85rem; }
  .mode-grid button span { font-size: 0.74rem; color: #999; line-height: 1.35; }
  .mode-grid button.active { background: #4080ff; border-color: #4080ff; color: white; }
  .mode-grid button.active span { color: rgba(255, 255, 255, 0.85); }
  .mode-grid button:hover:not(.active) { background: #333; }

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
</style>
