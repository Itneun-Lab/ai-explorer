<script lang="ts">
  import { isRetiredTool } from '../constants';
  let { onClose }: { onClose: () => void } = $props();
  function onKey(e: KeyboardEvent): void { if (e.key === 'Escape') onClose(); }
</script>

<svelte:window onkeydown={onKey} />

<div class="overlay" onclick={onClose} role="presentation">
  <div class="modal" onclick={(e) => e.stopPropagation()} role="dialog" aria-label="단축키 / 사용법">
    <h3>단축키 / 사용법</h3>

    <h4>터미널에서 CLI와 다르게 동작하는 키</h4>
    <ul>
      <li><kbd>Ctrl</kbd>+<kbd>C</kbd> — 선택한 글자 복사. AI 탭(claude·codex 등)에서는 작업을 멈추지 않으니 <kbd>Esc</kbd>로 멈추세요.
        {#if !isRetiredTool('shell')}셸 탭에서는 선택한 글자가 없으면 실행 중인 명령을 멈춥니다(Windows Terminal과 같음).{/if}</li>
      <li><kbd>Ctrl</kbd>+<kbd>V</kbd> 또는 <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>V</kbd> — 붙여넣기 ·
        <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>C</kbd> — 항상 복사만</li>
      <li><kbd>Shift</kbd>+<kbd>Enter</kbd> 또는 <kbd>Ctrl</kbd>+<kbd>J</kbd> — 입력창 줄바꿈 (claude·codex 모두)</li>
      <li><kbd>Ctrl</kbd>+<kbd>W</kbd> — 앱이 가로채지 않고 CLI로 보냅니다(앞 단어 지우기). 탭은 탭의 × 또는 우클릭 메뉴로 닫습니다.</li>
    </ul>

    <h4>탭과 화면</h4>
    <ul>
      <li><kbd>Alt</kbd>+<kbd>1</kbd>..<kbd>4</kbd> — 영역(페인) 포커스</li>
      <li><kbd>Ctrl</kbd>+<kbd>Tab</kbd> / <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Tab</kbd>, <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>→</kbd> / <kbd>←</kbd> — 다음 / 이전 탭</li>
      <li><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd> — 마지막으로 닫은 탭 다시 열기 (대화를 이어서 시작)</li>
      <li>탭 우클릭 — 폴더 열기 · 경로 복사 · 이름 변경 · 메모 · 고정 · 세션 닫기 · 탭 닫기</li>
      <li>영역 위쪽 ✎ — 탭 메모(이 탭의 역할·기준 문서 같은 것). 메모가 있으면 주황색, 없으면 흐리게 보이고 눌러서 바로 쓸 수 있습니다. 탭을 다시 시작하거나 다시 열어도 남습니다. CLI에는 전달되지 않습니다.</li>
      <li><strong>세션 닫기</strong>는 CLI를 끝내 메모리를 돌려받고 탭은 흐리게 남깁니다. 유휴 탭 자동 종료(설정 › 터미널)도 같은 일을 합니다.
        영역별 탭에서는 닫힌 탭을 누르면, 닫힌 탭 화면에서는 키나 <strong>다시 열기</strong>를 누르면 대화를 이어서 다시 시작합니다.
        닫힌 탭 화면에는 닫히기 직전 화면이 흐리게 남고, 앱을 다시 켜도 닫힌 채로 둡니다.
        <strong>탭 닫기</strong>는 탭까지 없앱니다.</li>
      <li>탭 더블클릭 — 이름 변경 · 탭 드래그 — 다른 영역으로 이동 · 영역 위쪽 ◰ — 최대화 / 복원</li>
      <li>상단 칩 버튼 — 실행 중인 세션과 메모리 사용량 (우클릭으로 세부정보 · 세션 닫기)</li>
      <li>상단 막대그래프 버튼 — Claude·Codex·agy의 계정과 사용량(5시간·주간 한도, 초기화 시각).
        CLI의 로그인 정보를 읽기만 하고, 창을 열 때만 조회합니다.</li>
      <li>상단 시계 버튼 — 탭에 건 예약 작업과 실행 기록. 탭에서 Claude·Codex에게 '매일 밤 10시에 ○○ 예약해줘'라고 하면 추가됩니다(설정 › 스킬에서 AI Explorer 스킬 묶음 적용).
        시간이 되면 그 탭이 쉬고 있을 때 프롬프트를 넣고, 탭이 닫혀 있거나 CLI가 꺼져 있으면 같은 대화로 다시 엽니다. 예약이 있는 탭에는 작은 시계가 붙습니다.</li>
      <li>Claude·Codex 탭 표시 — 도는 원: 작업 중 · 초록 ✓: 작업이 끝남 · 주황 !: 승인·선택을 기다림.
        ✓·!는 그 탭을 볼 때까지 남고, 창이나 그 탭을 보고 있지 않으면 Windows 알림도 뜹니다(설정 › 터미널 › 작업 완료 알림).
        청록 동그라미: 답은 끝났지만 백그라운드 작업이 남아 있음. Claude는 남은 셸·에이전트가 끝나야 ✓와 알림이 옵니다
        (개발 서버처럼 포트를 열고 계속 도는 것만 남았으면 바로 완료로 봅니다).</li>
      <li><strong>세로탭 그룹</strong> (설정 › 화면 › 화면 구성) — 왼쪽 그룹 하나가 한 화면이고 영역마다 탭이 하나입니다.
        ＋로 2분할·4분할 그룹을 만들고, 탭을 끌어다 그룹의 영역에 놓습니다(우클릭 › 그룹으로 이동도 됩니다).
        그룹 없이 탭만 열려면 ＋ › <strong>새 미배치 탭</strong>을 고르세요. 그 탭은 "미배치 탭"에 한 화면으로 열립니다.
        그룹 줄을 끌면 그룹 순서가 바뀝니다. 맨 아래 "탭 접기"를 누르면 세로탭이 접히고, 왼쪽 가장자리에 마우스를 올리면 나옵니다.
        그룹 색은 그룹 우클릭 메뉴에서 고르고, 세로탭 오른쪽 가장자리를 끌면 너비가 바뀝니다(두 번 누르면 기본 너비).
        그룹 우클릭 › <strong>그룹 세션 닫기</strong>는 그룹의 실행 중인 세션을 모두 닫고 그룹과 탭은 남깁니다. 그룹을 없애려면 <strong>그룹 해제</strong> 뒤 필요 없는 탭을 각각 닫으세요.
        <strong>그룹 닫기</strong>는 실행 중인 세션을 끝내고 그룹을 화면에서 감춥니다(탭과 대화는 그대로). ＋ › <strong>최근 그룹 열기…</strong>에서 다시 열면 탭이 '세션 닫힘' 상태로 돌아옵니다.
        이 화면 구성에서 <kbd>Ctrl</kbd>+<kbd>Tab</kbd>은 다음 그룹(화면), <kbd>Alt</kbd>+<kbd>1</kbd>..<kbd>4</kbd>는 영역 ①~④입니다.</li>
    </ul>

    <h4>폴더 열기와 창 닫기</h4>
    <ul>
      <li>터미널에서 <code>aie claude</code> (또는 <code>aie codex D:\repo</code>) — 현재 폴더를 이 앱의 탭으로 열기</li>
      <li>창의 × 는 앱을 트레이로 숨깁니다. 탭의 CLI는 계속 실행되며, 완전히 끄려면 트레이 아이콘 우클릭 › 종료.</li>
    </ul>
    <div class="actions"><button onclick={onClose}>닫기</button></div>
  </div>
</div>

<style>
  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.65); display: grid; place-items: center; z-index: 50; }
  .modal {
    background: #2a2a2a; color: #ddd; padding: 1.3rem 1.5rem; border-radius: 8px;
    width: min(620px, calc(100vw - 32px)); max-height: calc(100vh - 48px); overflow-y: auto;
  }
  h3 { margin: 0 0 0.6rem 0; }
  h4 { margin: 0.9rem 0 0.3rem; font-size: 0.88rem; color: #fff; }
  ul { margin: 0; padding-left: 1.2rem; line-height: 1.65; font-size: 0.86rem; }
  li { margin: 1px 0; }
  kbd { background: #1e1e1e; border: 1px solid #444; padding: 1px 6px; border-radius: 3px; font-size: 0.78rem; }
  code { font-family: Consolas, 'Cascadia Mono', monospace; background: #1e1e1e; padding: 0 4px; border-radius: 3px; font-size: 0.8rem; }
  .actions { margin-top: 1rem; display: flex; justify-content: flex-end; }
  button { padding: 0.4rem 0.9rem; border: 0; border-radius: 4px; background: #3a3a3a; color: #ddd; cursor: pointer; }
</style>
