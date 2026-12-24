import { TOOL_LABELS } from './constants';
import type { TabInfo, TabInfoState } from './api/types';
import { isModelTool, type TabModel } from '../../../shared/tabModel';

/**
 * Words for a tab's info (정보 보기 and the tab tooltips). The tab's own name
 * lives only in the app; the CLI knows its conversation by id and title, so
 * those two are what the tooltip adds below the name.
 */

export const TAB_INFO_STATE_LABELS: Record<TabInfoState, string> = {
  running: '실행 중',
  starting: 'CLI 시작 중',
  'cli-gone': 'CLI 종료됨 (터미널만 남음)',
  standby: '대기 (키를 누르면 같은 대화로 이어서 시작)',
  closed: '세션 닫힘 (누르면 복원)',
  exited: '종료됨',
};

const NONE = '없음';
/** A tab with no model or effort of its own: the CLI's settings decide. */
export const CLI_DEFAULT = 'CLI 기본값';

/** Tools whose tabs have a CLI conversation to ask about (the daemon's rule). */
const CONVERSATION_TOOLS: readonly string[] = ['claude', 'codex', 'agy'];
export const hasCliConversation = (tool: string): boolean => CONVERSATION_TOOLS.includes(tool);

/** Same shape as the daemon's CONVERSATION_ID (session/shellResolver.ts):
 *  what the app takes for a CLI conversation id. */
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The conversation id a tab row shows, as the daemon reports it (row.cliSessionId
 *  when it is one, else null). */
export const trackedConversationId = (cliSessionId: string | null | undefined): string | null =>
  cliSessionId && CONVERSATION_ID.test(cliSessionId) ? cliSessionId : null;

/** The name a tool goes by in the app (Claude, Antigravity, …). */
export const toolLabel = (tool: string): string => (TOOL_LABELS as Record<string, string>)[tool] ?? tool;

/** `base` (the tab's usual tooltip) with the CLI conversation's title and id
 *  on the lines below. `base` as it is while there is no info yet, and for a
 *  tab with no CLI conversation (a terminal). */
export function tabTooltip(base: string, info: TabInfo | null): string {
  const c = info?.conversation;
  if (!c) return base;
  return `${base}\nCLI 대화 제목: ${c.title ?? NONE}\nCLI 대화 id: ${c.id ?? NONE}`;
}

const two = (n: number): string => String(n).padStart(2, '0');

/** `2026-12-15 16:07:20`, local time. */
export function formatInfoTime(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return NONE;
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

export interface TabInfoRow {
  key: string;
  label: string;
  value: string;
  /** What the copy button copies; absent = no button (nothing to copy). */
  copy?: string;
  /** Small grey note under the value. */
  note?: string;
}

/** The rows of the 정보 보기 window, in order. `tm`: the tab's model and effort
 *  (the tab row has them, the daemon's info does not); without it no model
 *  rows are shown. */
export function tabInfoRows(info: TabInfo, tm?: Partial<TabModel> | null): TabInfoRow[] {
  const rows: TabInfoRow[] = [];
  const add = (key: string, label: string, value: string | null, extra: { copyable?: boolean; note?: string } = {}): void => {
    const row: TabInfoRow = { key, label, value: value ?? NONE };
    if (value && extra.copyable) row.copy = value;
    if (extra.note) row.note = extra.note;
    rows.push(row);
  };
  add('label', '탭 이름', info.tabLabel, { copyable: true, note: '이 이름은 앱에만 있고 CLI는 모릅니다.' });
  add('tool', 'CLI 종류', toolLabel(info.tool));
  // Only a tab started as the CLI itself has a model of its own to show.
  if (tm && isModelTool(info.tool) && (!info.command || info.command.toLowerCase() === info.tool)) {
    for (const [key, label, value] of [['model', '모델', tm.model], ['effort', 'effort', tm.effort]] as const) {
      rows.push({ key, label, value: value || CLI_DEFAULT, ...(value ? { copy: value } : {}) });
    }
  }
  if (info.conversation) {
    add('conversationId', 'CLI 대화 id', info.conversation.id, { copyable: true });
    add('conversationTitle', 'CLI 대화 제목', info.conversation.title, {
      copyable: true,
      ...(info.tool === 'agy' ? { note: 'Antigravity는 대화 제목을 제공하지 않습니다.' }
        : info.conversation.title === null ? { note: '아직 제목이 없거나 CLI 기록을 읽지 못했습니다.' } : {}),
    });
  }
  add('cwd', '작업 폴더', info.cwd, { copyable: true });
  add('command', '시작 명령', info.command ?? `${info.tool} (저장된 명령 없음)`, {
    ...(info.command ? { copyable: true } : {}),
    note: '설정의 추가 옵션은 포함되지 않습니다.',
  });
  if (info.profile) add('profile', '프로필', info.profile);
  add('state', '상태', TAB_INFO_STATE_LABELS[info.state]);
  add('createdAt', '만든 시각', formatInfoTime(info.createdAt));
  add('lastSeenAt', '마지막 활동 시각', formatInfoTime(info.lastSeenAt), { note: '터미널 출력이 마지막으로 있던 시각입니다 (2초 단위).' });
  add('id', '앱 세션 id', info.id, { copyable: true });
  add('logDir', '세션 로그 폴더', info.logDir, { copyable: true, note: 'events.ndjson (커지면 events-2.ndjson …)' });
  return rows;
}
