import { compareTabOrder, type CreateSessionRequest, type SessionRow } from '../api/types';
import { HttpClient } from '../api/httpClient';
import { liftDataUnreachable } from './storageStore.svelte';

/** Where a tab sat before it was reopened: reopening (다시 열기, ↻) makes a new row, and a new row would otherwise go to the end.
 *  `before`/`after`: the ids around it then, nearest first. */
interface Spot { oldId: string; before: string[]; after: string[]; index: number }

/** Index in `rows` that puts a reopened tab back in its spot: beside the old
 *  row if a refresh still lists it, else right after the nearest tab that was
 *  before it, else right before the nearest that was after it. A neighbour
 *  reopened too counts under its new id. */
function spotIndex(rows: readonly SessionRow[], spot: Spot, successor: (id: string) => string | undefined): number {
  const find = (id: string): number => rows.findIndex((s) => s.id === id);
  const at = (id: string): number => {
    const i = find(id);
    if (i >= 0) return i;
    const next = successor(id);
    return next === undefined ? -1 : find(next);
  };
  const old = find(spot.oldId);
  if (old >= 0) return old + 1;
  for (const id of spot.before) {
    const i = at(id);
    if (i >= 0) return i + 1;
  }
  for (const id of spot.after) {
    const i = at(id);
    if (i >= 0) return i;
  }
  return Math.min(spot.index, rows.length);
}

/** Placements and old → new ids kept at most (oldest dropped). */
const MAX_REMEMBERED = 64;
function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.set(key, value);
  if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value as K);
}

export class SessionsStore {
  sessions = $state<SessionRow[]>([]);

  /** New ids from a reopen → the spot they take when first listed. Kept
   *  until then, so a failed list right after the reopen doesn't lose it. */
  private readonly placements = new Map<string, Spot>();

  /** Numbers the list requests; an answer older than one already applied is
   *  dropped (it could bring back a tab that has since been replaced). */
  private refreshSeq = 0;
  private appliedSeq = 0;

  constructor(private readonly client = new HttpClient()) {}

  /** A pane's tabs in display order: pinned tabs first (in pin order), then
   *  the rest in their stored place (tabOrder) — not list order, which puts
   *  running and recently used tabs first. TabBar and Ctrl+Tab cycling share
   *  this so the cycle matches what the user sees. */
  tabsInPane(paneId: string): SessionRow[] {
    const inPane = this.sessions.filter((s) => s.paneId === paneId).sort(compareTabOrder);
    const pinned = inPane.filter((s) => s.pinnedAt != null).sort((a, b) => (a.pinnedAt ?? 0) - (b.pinnedAt ?? 0));
    return pinned.length === 0 ? inPane : [...pinned, ...inPane.filter((s) => s.pinnedAt == null)];
  }

  async refresh(): Promise<void> {
    const seq = ++this.refreshSeq;
    const fresh = await this.client.listSessions();
    // A later request's answer is already in: it is at least as new as this.
    if (seq < this.appliedSeq) return;
    this.appliedSeq = seq;
    // In-place reconciliation, not `this.sessions = fresh`. Reassigning the
    // whole $state array makes every downstream `{#each ... as s (s.id)}`
    // see a brand-new array reference *and* brand-new SessionRow object
    // references. Even though Svelte's keyed-each is supposed to preserve
    // components by id, in practice the combination of array reassignment +
    // wholly-new item references caused every iteration block to tear down
    // and remount — which meant every running terminal's TerminalView was
    // disposed and recreated, paying a full WS attach + fromSeq=1 server
    // replay on every tab add/close. Mutating in place keeps both refs
    // stable, so unrelated terminals stay mounted across refreshes.
    const freshById = new Map(fresh.map((s) => [s.id, s]));
    // Remove sessions the server no longer reports.
    for (let i = this.sessions.length - 1; i >= 0; i--) {
      if (!freshById.has(this.sessions[i]!.id)) this.sessions.splice(i, 1);
    }
    // Update existing rows in place; append truly new ones at the end, except
    // a reopened tab, which goes back where it was.
    const existingById = new Map(this.sessions.map((s) => [s.id, s]));
    for (const s of fresh) {
      const existing = existingById.get(s.id);
      if (existing) Object.assign(existing, s);
      else {
        const spot = this.placements.get(s.id);
        if (spot) {
          this.sessions.splice(spotIndex(this.sessions, spot, this.successor), 0, s);
          this.placements.delete(s.id);
        } else this.sessions.push(s);
      }
    }
  }

  /** Old id → the id its reopen made. Lets tabs reopened at the same time
   *  find a neighbour that was reopened too. Only the latest are kept. */
  private readonly reopenedAs = new Map<string, string>();

  /** What a reopened tab is now called (following repeated reopens), once it
   *  is in its place. One still waiting for its place may sit at the end for
   *  now, so it is no anchor: the next neighbour is used instead. */
  private readonly successor = (oldId: string): string | undefined => {
    let id = this.reopenedAs.get(oldId);
    for (let hops = 0; id !== undefined && hops < 16; hops++) {
      const next = this.reopenedAs.get(id);
      if (next === undefined) break;
      id = next;
    }
    return id !== undefined && this.placements.has(id) ? undefined : id;
  };

  private spotOf(id: string): Spot | null {
    const i = this.sessions.findIndex((s) => s.id === id);
    if (i < 0) return null;
    const ids = this.sessions.map((s) => s.id);
    return { oldId: id, before: ids.slice(0, i).reverse(), after: ids.slice(i + 1), index: i };
  }

  /** Refresh after a reopen so the new row lands in the old one's spot. */
  private async refreshPlacing(newId: string, spot: Spot | null): Promise<void> {
    if (!spot || newId === spot.oldId) { await this.refresh(); return; }
    remember(this.placements, newId, spot);
    remember(this.reopenedAs, spot.oldId, newId);
    // If this fails, the placement waits for the next list that has the row.
    await this.refresh();
    const from = this.sessions.findIndex((s) => s.id === newId);
    if (from < 0) return;
    this.placements.delete(newId);
    // A refresh started by something else may have listed it first, at the end.
    const to = spotIndex(this.sessions.filter((s) => s.id !== newId), spot, this.successor);
    if (to === from) return;
    const [row] = this.sessions.splice(from, 1);
    this.sessions.splice(to, 0, row!);
  }

  async create(req: CreateSessionRequest): Promise<string> {
    const id = await this.client.createSession(req).catch((e: unknown) => { throw liftDataUnreachable(e); });
    await this.refresh();
    return id;
  }

  async kill(id: string): Promise<void> {
    await this.client.killSession(id);
    await this.refresh();
  }

  /** Suspend (orphan) a running session — the "세션 닫기" action. Keeps it
   *  restorable; the faded tab can be clicked to acceptRestore. `reopening`:
   *  the caller opens it again itself (see HttpClient.suspendSession). */
  async suspend(id: string, reopening = false): Promise<void> {
    await this.client.suspendSession(id, reopening);
    await this.refresh();
  }

  /**
   * Kill + respawn the PTY in place. Returns the new sid so the caller can
   * update layoutStore.activeByPane (the new sid takes over the same pane).
   */
  async restart(
    id: string,
    dim: { cols: number; rows: number },
    opts: { yoloMode?: boolean } = {},
  ): Promise<string> {
    const spot = this.spotOf(id);
    const newId = await this.client.restartSession(id, dim, opts);
    await this.refreshPlacing(newId, spot);
    return newId;
  }

  /**
   * 이 CLI 기본모델 변경. A running tab is restarted on its conversation: the new id
   * is returned and its row takes the old one's place, as in restart. A tab
   * with no process only has the values saved and keeps its id.
   */
  async setModel(
    id: string,
    body: { model: string | null; effort: string | null; cols: number; rows: number },
  ): Promise<string> {
    const spot = this.spotOf(id);
    const { id: newId } = await this.client.setTabModel(id, body);
    await this.refreshPlacing(newId, spot);
    return newId;
  }

  async rename(id: string, label: string): Promise<void> {
    await this.client.renameSession(id, label);
    this.sessions = this.sessions.map((s) => (s.id === id ? { ...s, tabLabel: label } : s));
  }

  async setPinned(id: string, pinned: boolean): Promise<void> {
    await this.client.pinSession(id, pinned);
    await this.refresh();
  }

  /** 탭 메모: blank (after trimming) removes it — the daemon stores null. */
  async setNote(id: string, note: string): Promise<void> {
    await this.client.setSessionNote(id, note);
    const tabNote = note.trim() === '' ? null : note;
    this.sessions = this.sessions.map((s) => (s.id === id ? { ...s, tabNote } : s));
  }

  async movePane(id: string, paneId: string): Promise<void> {
    await this.client.movePane(id, paneId);
    this.sessions = this.sessions.map((s) => (s.id === id ? { ...s, paneId } : s));
  }

  async openFolder(id: string): Promise<void> {
    await this.client.openFolder(id);
  }

  async openLogFolder(id: string): Promise<void> {
    await this.client.openLogFolder(id);
  }

  /** Lazily wake up an orphaned session — used when the user clicks its tab. */
  async acceptRestore(
    orphanedId: string,
    dim: { cols: number; rows: number },
    opts: { yoloMode?: boolean } = {},
  ): Promise<string> {
    const spot = this.spotOf(orphanedId);
    const newId = await this.client.acceptRestore(orphanedId, dim, opts)
      .catch((e: unknown) => { throw liftDataUnreachable(e); });
    await this.refreshPlacing(newId, spot);
    return newId;
  }

  /** The daemon reopened a tab by itself (a schedule): list its new row in
   *  the old one's place. Comes before that reopen's sessions-changed, so
   *  the old row is usually still listed; a repeat is harmless. */
  async placeReplaced(oldId: string, newId: string): Promise<void> {
    await this.refreshPlacing(newId, this.spotOf(oldId));
  }

  async discardRestore(orphanedId: string): Promise<void> {
    await this.client.discardRestore(orphanedId);
    await this.refresh();
  }
}

export const sessionsStore = new SessionsStore();
