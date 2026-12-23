/**
 * 포커스 문제 진단용 **분석 로그**. 에러/정보 로그(console.warn/error)와
 * 분리된 별도 채널이며 기본은 꺼져 있다 — 켜지 않으면 아무것도 기록하지
 * 않아 성능·메모리 영향이 없다.
 *
 * 사용법 (F12 콘솔):
 *   __aiFocusDebug(true)   // 켜기 (localStorage에 저장되어 새로고침 후에도 유지)
 *   … 문제 재현 (예: 다른 pane에서 claude 한글 문서 작업 중 타이핑) …
 *   __aiFocusDump()        // 최근 이벤트 타임라인 출력 → 복사해서 공유
 *   __aiFocusClear()       // 버퍼 비우기
 *   __aiFocusDebug(false)  // 끄기
 *
 * 무엇을 기록하나:
 *   focusin/focusout — 브라우저 포커스가 어디서 어디로 이동했는지. focusout의
 *     `to`(relatedTarget)가 "무엇이 입력창의 포커스를 가져갔는가"를 그대로
 *     보여준다. 포커스 핑퐁(proxy↔xterm-helper)의 결정적 증거.
 *   comp-start/comp-end — 한글 조합 경계. 조합 도중 focusout이 끼면 조합이
 *     깨져 딩동·입력 유실이 난다.
 *   pane-refocus / inst-focus — 우리 코드가 의도적으로 포커스를 옮긴 지점.
 *   ime-recover — ImeGuard가 조합 꼬임을 감지해 복구를 시도한 지점.
 */

const RING = 4000;
let enabled = false;
let started = false;
const buf: string[] = [];

/** 요소를 짧게 식별 — 첫 클래스명(없으면 태그) + 가장 가까운 세션 slot의
 *  꼬리 6자. 예: "proxy-input#8b3f21", "xterm-helper-textarea#8b3f21". */
function describe(t: EventTarget | null): string {
  if (!t || !(t instanceof Element)) return 'null';
  const cls = typeof t.className === 'string' && t.className
    ? (t.className.split(/\s+/)[0] || t.tagName.toLowerCase())
    : t.tagName.toLowerCase();
  const sid = t.closest?.('[data-sid]')?.getAttribute('data-sid');
  return sid ? `${cls}#${sid.slice(-6)}` : cls;
}

function push(event: string, detail?: Record<string, unknown>): void {
  if (!enabled) return;
  let line = `${performance.now().toFixed(0)} ${event}`;
  if (detail) line += ' ' + JSON.stringify(detail);
  buf.push(line);
  if (buf.length > RING) buf.shift();
}

/** 분석 이벤트 기록. 꺼져 있으면 no-op. */
export function flog(event: string, detail?: Record<string, unknown>): void {
  push(event, detail);
}

/** 앱 마운트 시 1회 호출. window 헬퍼를 등록하고, 켜져 있으면 document 레벨
 *  focus 이동을 캡처 단계에서 추적한다. */
export function initFocusDebug(): void {
  if (started) return;
  started = true;
  try { enabled = localStorage.getItem('ai-focus-debug') === '1'; } catch { /* private mode */ }

  const w = window as unknown as Record<string, unknown>;
  w['__aiFocusDebug'] = (on: boolean): string => {
    enabled = !!on;
    try { localStorage.setItem('ai-focus-debug', on ? '1' : '0'); } catch { /* */ }
    return `focus debug ${on ? 'ON' : 'OFF'}`;
  };
  w['__aiFocusDump'] = (): string => buf.join('\n');
  w['__aiFocusClear'] = (): string => { buf.length = 0; return 'cleared'; };

  // 캡처 단계 — 모든 포커스 이동을 우리 핸들러보다 먼저 관찰한다. 기록은
  // enabled일 때만(push 내부 가드), 리스너 등록 자체는 항상 하되 비용은 미미.
  document.addEventListener('focusin', (e) => push('focusin', { to: describe(e.target) }), true);
  document.addEventListener('focusout', (e) => push('focusout', {
    from: describe(e.target),
    to: describe((e as FocusEvent).relatedTarget),
  }), true);
}
