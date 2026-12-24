import type { RemoteTab, RemoteTabState } from './types';

export type BadgeTone = 'work' | 'done' | 'input' | 'muted';

/**
 * State badges of the list and the tab bar. `idle` (running, nothing new) has
 * no badge, like the desktop tab; 대기 is the app's word for standby.
 */
export const STATE_BADGE: Record<RemoteTabState, { label: string; tone: BadgeTone } | null> = {
  working: { label: '작업 중', tone: 'work' },
  background: { label: '백그라운드 실행 중', tone: 'work' },
  done: { label: '✓ 끝남', tone: 'done' },
  input: { label: '! 확인 필요', tone: 'input' },
  idle: null,
  starting: { label: '시작 중', tone: 'muted' },
  standby: { label: '대기', tone: 'muted' },
  closed: { label: '닫힘', tone: 'muted' },
  exited: { label: '종료', tone: 'muted' },
};

export interface TabSection {
  /** '' for tabs without a group. */
  key: string;
  name: string | null;
  tabs: RemoteTab[];
}

/** Groups the list as it comes (desktop order); a group appears where its first tab is. */
export function sectionsOf(tabs: RemoteTab[]): TabSection[] {
  const sections: TabSection[] = [];
  const byKey = new Map<string, TabSection>();
  for (const t of tabs) {
    const key = t.group?.id ?? '';
    let s = byKey.get(key);
    if (!s) {
      s = { key, name: t.group?.name ?? null, tabs: [] };
      byKey.set(key, s);
      sections.push(s);
    }
    s.tabs.push(t);
  }
  return sections;
}
