/**
 * Which 세로탭 그룹 menu is open. The rail and every slot only ask for a menu;
 * GroupMenus renders the one open menu plus its dialogs in a single place.
 */
export type GroupMenuRequest =
  | { kind: 'tab'; sid: string; x: number; y: number }
  | { kind: 'group'; groupId: string; x: number; y: number }
  | { kind: 'place'; sid: string; x: number; y: number }
  | { kind: 'add'; x: number; y: number }
  /** 최근 그룹 열기: the picker of closed groups (opened from the add menu). */
  | { kind: 'recent'; x: number; y: number };

class GroupUi {
  menu = $state<GroupMenuRequest | null>(null);
  /** Group whose name is being edited in place in the 세로탭 (a new group
   *  starts here so the name can be typed right away). */
  renaming = $state<string | null>(null);

  open(req: GroupMenuRequest): void { this.menu = req; }
  close(): void { this.menu = null; }
  startRename(groupId: string): void { this.menu = null; this.renaming = groupId; }
  endRename(groupId: string): void { if (this.renaming === groupId) this.renaming = null; }
}

export const groupUi = new GroupUi();
