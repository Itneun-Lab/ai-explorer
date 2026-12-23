/**
 * 탭 메모 popup: which tab's note is being edited. The tab menus and the
 * memo buttons only ask; TabNoteModal (mounted once in MainScreen) shows it.
 */
class TabNoteStore {
  sid = $state<string | null>(null);
  open(sid: string): void { this.sid = sid; }
  close(): void { this.sid = null; }
}

export const tabNoteStore = new TabNoteStore();

/** Same limit as the daemon (SessionManager.TAB_NOTE_MAX). */
export const TAB_NOTE_MAX = 2000;

/** Memo button tooltip: the note's start, or how to add one. */
export function noteButtonTitle(note: string | null | undefined): string {
  if (!note) return '메모 없음 — 눌러서 이 탭의 메모 쓰기';
  const oneLine = note.replace(/\s+/g, ' ').trim();
  return `메모: ${oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine}`;
}
