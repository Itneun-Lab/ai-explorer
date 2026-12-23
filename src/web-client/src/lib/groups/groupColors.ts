/**
 * 세로탭 그룹 colours, after tauri-lab's tab groups: eight names stored on
 * the group (the daemon only knows the names), shown here as hues tuned for
 * the dark rail. No colour (null) keeps the look groups had before colours —
 * the gold folder and grey guide line.
 */
export const GROUP_COLORS = ['green', 'blue', 'purple', 'pink', 'red', 'orange', 'yellow', 'gray'] as const;
export type GroupColor = (typeof GROUP_COLORS)[number];

export const GROUP_COLOR_LABELS: Record<GroupColor, string> = {
  green: '초록', blue: '파랑', purple: '보라', pink: '분홍',
  red: '빨강', orange: '주황', yellow: '노랑', gray: '회색',
};

/** Hues on #1b1b1c. Yellow is a lemon, not the gold of an uncoloured folder. */
export const GROUP_COLOR_HEX: Record<GroupColor, string> = {
  green: '#51c46a', blue: '#4dabf7', purple: '#9b7bff', pink: '#f06595',
  red: '#ff6b6b', orange: '#ff922b', yellow: '#f2e35c', gray: '#a5adb6',
};

export function isGroupColor(v: unknown): v is GroupColor {
  return typeof v === 'string' && (GROUP_COLORS as readonly string[]).includes(v);
}

/** The hex to paint a group with, or null for the uncoloured look. */
export function groupHex(c: string | null | undefined): string | null {
  return isGroupColor(c) ? GROUP_COLOR_HEX[c] : null;
}

/** For a new group: the least-used colour, ties in palette order. */
export function nextGroupColor(groups: readonly { color?: string | null }[]): GroupColor {
  const counts = new Map<GroupColor, number>();
  for (const g of groups) if (isGroupColor(g.color)) counts.set(g.color, (counts.get(g.color) ?? 0) + 1);
  let best: GroupColor = GROUP_COLORS[0];
  for (const c of GROUP_COLORS) if ((counts.get(c) ?? 0) < (counts.get(best) ?? 0)) best = c;
  return best;
}
