import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GROUP_COLORS,
  type GroupColor, type HistoryRow, type NewSession, type PaneRow, type SessionRow, type SessionStatus, type TabGroupRow, type Tool,
} from '../types/session.js';

/** A stored colour this version doesn't know (a newer build's) reads as none. */
const asGroupColor = (c: string | null): GroupColor | null =>
  c !== null && (GROUP_COLORS as readonly string[]).includes(c) ? (c as GroupColor) : null;

/**
 * Give every open tab (running or orphaned) without a place one, after the
 * numbered tabs, in the order the bar showed them at start before places
 * were stored: most recently seen first. (A row still 'running' here is left
 * from a crash; the start that follows marks it orphaned before listing, so
 * its status doesn't count.) Runs on every open, so the first start after the
 * upgrade looks as before and then stays put, and a tab an older build added
 * in between (it leaves the column empty) goes last.
 */
function numberUnorderedTabs(db: Database.Database): void {
  db.transaction(() => {
    const rows = db.prepare(`
      SELECT id FROM sessions
      WHERE tab_order IS NULL AND status IN ('running', 'orphaned')
      ORDER BY last_seen_at DESC, created_at, id
    `).all() as { id: string }[];
    if (rows.length === 0) return;
    const max = (db.prepare(`SELECT MAX(tab_order) AS m FROM sessions`).get() as { m: number | null }).m ?? 0;
    const set = db.prepare(`UPDATE sessions SET tab_order = ? WHERE id = ?`);
    rows.forEach((r, i) => set.run(max + 1 + i, r.id));
  })();
}

/** A new row's place: after every other tab. */
const NEXT_TAB_ORDER = `(SELECT COALESCE(MAX(tab_order), 0) + 1 FROM sessions)`;

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = join(__dirname, 'schema.sql');
/** PRAGMA user_version of a DB this version has opened. Raise it with every
 *  change to the tables: the next start then backs the DB up first
 *  (MetadataStore.test.ts fails when the tables change without it). */
const SCHEMA_VERSION = 2;

function quickCheck(db: Database.Database): void {
  const r = db.pragma('quick_check(1)', { simple: true });
  if (r !== 'ok') throw Object.assign(new Error(`quick_check: ${String(r)}`), { code: 'SQLITE_CORRUPT' });
}

export class MetadataStore {
  private constructor(private readonly db: Database.Database) {}

  /** `beforeUpgrade` runs on an existing DB from an older version, before its
   *  tables change. Throws (with the file closed) when the DB is broken. */
  static open(path: string, opts: { beforeUpgrade?: (store: MetadataStore) => void } = {}): MetadataStore {
    const db = new Database(path);
    try { return MetadataStore.prepare(db, opts.beforeUpgrade); }
    catch (err) {
      db.close();
      throw err;
    }
  }

  /** Throws unless the file is a readable, sound DB. Changes nothing. */
  static verify(path: string): void {
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try { quickCheck(db); } finally { db.close(); }
  }

  private static prepare(db: Database.Database, beforeUpgrade?: (store: MetadataStore) => void): MetadataStore {
    quickCheck(db);
    const version = db.pragma('user_version', { simple: true }) as number;
    const existing = db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'sessions'`).get() !== undefined;
    if (existing && version < SCHEMA_VERSION) beforeUpgrade?.(new MetadataStore(db));
    db.pragma('journal_mode = WAL');
    // NORMAL is the recommended pairing with WAL: commits no longer fsync
    // (checkpoints still do), so the DB stays consistent and only the last
    // few commits can be lost on an OS crash / power cut — fine for tab
    // metadata, and it takes the disk flush off the main process.
    db.pragma('synchronous = NORMAL');
    db.exec(readFileSync(SCHEMA_PATH, 'utf8'));
    // Columns added after the first release — CREATE TABLE IF NOT EXISTS
    // leaves existing DBs on the old shape, so add them in place.
    const cols = new Set((db.prepare(`PRAGMA table_info(sessions)`).all() as { name: string }[]).map((c) => c.name));
    if (!cols.has('pinned_at')) db.exec(`ALTER TABLE sessions ADD COLUMN pinned_at INTEGER`);
    if (!cols.has('log_root')) db.exec(`ALTER TABLE sessions ADD COLUMN log_root TEXT`);
    if (!cols.has('group_id')) db.exec(`ALTER TABLE sessions ADD COLUMN group_id TEXT`);
    if (!cols.has('group_slot')) db.exec(`ALTER TABLE sessions ADD COLUMN group_slot INTEGER`);
    // When the session was closed on purpose (세션 닫기, 유휴 탭 자동 종료): app
    // start leaves such a tab closed. Up to v3.5.85 only the app's own closing
    // was stamped (then shown as "대기"), so older rows the user closed are null.
    if (!cols.has('standby_at')) db.exec(`ALTER TABLE sessions ADD COLUMN standby_at INTEGER`);
    // Tab-bar order. Until v3.5.55 the bar followed the list order (running
    // first, then most recently seen), so it changed on every restart.
    if (!cols.has('tab_order')) db.exec(`ALTER TABLE sessions ADD COLUMN tab_order INTEGER`);
    // 탭 메모: the user's own note on the tab (shown only in the app).
    if (!cols.has('tab_note')) db.exec(`ALTER TABLE sessions ADD COLUMN tab_note TEXT`);
    // Per-tab model and effort (shared/tabModel.ts); null = the CLI's own default.
    if (!cols.has('model')) db.exec(`ALTER TABLE sessions ADD COLUMN model TEXT`);
    if (!cols.has('effort')) db.exec(`ALTER TABLE sessions ADD COLUMN effort TEXT`);
    numberUnorderedTabs(db);
    const groupCols = new Set((db.prepare(`PRAGMA table_info(tab_groups)`).all() as { name: string }[]).map((c) => c.name));
    if (!groupCols.has('color')) db.exec(`ALTER TABLE tab_groups ADD COLUMN color TEXT`);
    // 그룹 닫기: when the group was closed (null = open).
    if (!groupCols.has('closed_at')) db.exec(`ALTER TABLE tab_groups ADD COLUMN closed_at INTEGER`);
    // A newer version's number stays: it only ever adds to the tables.
    if (version < SCHEMA_VERSION) db.pragma(`user_version = ${SCHEMA_VERSION}`);
    return new MetadataStore(db);
  }

  close(): void {
    this.db.close();
  }

  /** The open database, for stores that keep their own tables in it
   *  (schedule/ScheduleStore). */
  get handle(): Database.Database {
    return this.db;
  }

  listSessions(status: SessionStatus): SessionRow[] {
    const stmt = this.db.prepare(`
      SELECT id, tool, cwd, command, profile, pane_id AS paneId, tab_label AS tabLabel,
             cli_session_id AS cliSessionId, status, exit_code AS exitCode,
             created_at AS createdAt, last_seen_at AS lastSeenAt, closed_at AS closedAt,
             pinned_at AS pinnedAt, group_id AS groupId, group_slot AS groupSlot,
             standby_at AS standbyAt, tab_order AS tabOrder, tab_note AS tabNote,
             model, effort
      FROM sessions WHERE status = ?
      ORDER BY last_seen_at DESC
    `);
    return stmt.all(status) as SessionRow[];
  }

  createSession(s: NewSession, now: number): void {
    const stmt = this.db.prepare(`
      INSERT INTO sessions
        (id, tool, cwd, command, profile, pane_id, tab_label,
         cli_session_id, status, exit_code, created_at, last_seen_at, closed_at, log_root,
         group_id, group_slot, tab_order, model, effort)
      VALUES
        (@id, @tool, @cwd, @command, @profile, @paneId, @tabLabel,
         @cliSessionId, 'running', NULL, @createdAt, @lastSeenAt, NULL, @logRoot,
         @groupId, @groupSlot, COALESCE(@tabOrder, ${NEXT_TAB_ORDER}), @model, @effort)
    `);
    const run = this.db.transaction(() => {
      stmt.run({
        id: s.id,
        cliSessionId: s.cliSessionId ?? null,
        tool: s.tool,
        cwd: s.cwd,
        command: s.command ?? null,
        profile: s.profile ?? null,
        paneId: s.paneId ?? null,
        tabLabel: s.tabLabel ?? null,
        logRoot: s.logRoot ?? null,
        groupId: s.groupId ?? null,
        groupSlot: s.groupId == null ? null : (s.groupSlot ?? null),
        tabOrder: s.tabOrder ?? null,
        model: s.model ?? null,
        effort: s.effort ?? null,
        createdAt: now,
        lastSeenAt: now,
      });
      // Every running row is born here (a new tab, a reopen or restart under a
      // new id, a restore), so a tab that comes alive inside a closed group
      // opens the group again — it must not stay hidden behind a live tab.
      if (s.groupId != null) {
        this.db.prepare(`UPDATE tab_groups SET closed_at = NULL WHERE id = ? AND closed_at IS NOT NULL`).run(s.groupId);
      }
    });
    run();
  }

  /** Folder holding the session's event log, or null for a row written
   *  before log roots were recorded (see backfillLogRoot). */
  getLogRoot(id: string): string | null {
    const row = this.db.prepare(`SELECT log_root AS logRoot FROM sessions WHERE id = ?`).get(id) as
      { logRoot: string | null } | undefined;
    return row?.logRoot ?? null;
  }

  /** Stamp rows from before log roots were recorded with the folder their
   *  logs were written to (the data folder this daemon started with).
   *  Returns how many rows were filled. */
  backfillLogRoot(root: string): number {
    return this.db.prepare(`UPDATE sessions SET log_root = ? WHERE log_root IS NULL`).run(root).changes;
  }

  /** Every log folder sessions were written to — log retention walks them all. */
  logRoots(): string[] {
    return (this.db.prepare(`SELECT DISTINCT log_root AS r FROM sessions WHERE log_root IS NOT NULL`).all() as
      { r: string }[]).map((x) => x.r);
  }

  getSession(id: string): SessionRow | null {
    const stmt = this.db.prepare(`
      SELECT id, tool, cwd, command, profile, pane_id AS paneId, tab_label AS tabLabel,
             cli_session_id AS cliSessionId, status, exit_code AS exitCode,
             created_at AS createdAt, last_seen_at AS lastSeenAt, closed_at AS closedAt,
             pinned_at AS pinnedAt, group_id AS groupId, group_slot AS groupSlot,
             standby_at AS standbyAt, tab_order AS tabOrder, tab_note AS tabNote,
             model, effort
      FROM sessions WHERE id = ?
    `);
    return (stmt.get(id) as SessionRow | undefined) ?? null;
  }

  updateLastSeen(id: string, ts: number): void {
    this.db.prepare(`UPDATE sessions SET last_seen_at = ? WHERE id = ?`).run(ts, id);
  }
  markRunningAsOrphaned(closedAt: number): void {
    this.db.prepare(`
      UPDATE sessions SET status = 'orphaned', closed_at = ?
      WHERE status = 'running'
    `).run(closedAt);
  }

  closeSession(id: string, exitCode: number, closedAt: number): void {
    this.db.prepare(`
      UPDATE sessions SET status = 'exited', exit_code = ?, closed_at = ?
      WHERE id = ?
    `).run(exitCode, closedAt, id);
  }

  /** Transition an orphaned session to 'exited' so it stops appearing in restore offers. */
  discardOrphan(id: string, closedAt: number): boolean {
    const info = this.db.prepare(`
      UPDATE sessions SET status = 'exited', closed_at = ?
      WHERE id = ? AND status = 'orphaned'
    `).run(closedAt, id);
    return info.changes > 0;
  }

  /**
   * Closed, but to come back (다시 시작 between its two CLIs): move a single *running* session to 'orphaned'
   * and stamp closed_at. Sibling of discardOrphan/closeSession but for the
   * running→orphaned direction. No-op (returns false) if the row isn't
   * currently running — e.g. a natural PTY exit already moved it to 'exited'.
   */
  orphanOne(id: string, closedAt: number): boolean {
    const info = this.db.prepare(`
      UPDATE sessions SET status = 'orphaned', closed_at = ?
      WHERE id = ? AND status = 'running'
    `).run(closedAt, id);
    return info.changes > 0;
  }

  /** The CLI's own conversation id for the tab (claude/codex), or null when
   *  it isn't known (then restarts continue the folder's latest one). */
  setCliSessionId(id: string, cliSessionId: string | null): void {
    this.db.prepare(`UPDATE sessions SET cli_session_id = ? WHERE id = ?`)
      .run(cliSessionId, id);
  }

  /** 세션 닫기 (the user's, or 유휴 탭 자동 종료): like {@link orphanOne}, and
   *  stamped so the next app start leaves it closed. */
  standbyOne(id: string, at: number): boolean {
    const info = this.db.prepare(`
      UPDATE sessions SET status = 'orphaned', closed_at = ?, standby_at = ?
      WHERE id = ? AND status = 'running'
    `).run(at, at, id);
    return info.changes > 0;
  }

  upsertPane(p: PaneRow): void {
    this.db.prepare(`
      INSERT INTO panes (pane_id, tool, active_session_id)
      VALUES (@paneId, @tool, @activeSessionId)
      ON CONFLICT(pane_id) DO UPDATE SET
        tool = excluded.tool,
        active_session_id = excluded.active_session_id
    `).run(p);
  }

  getPane(paneId: string): PaneRow | null {
    const row = this.db.prepare(`
      SELECT pane_id AS paneId, tool, active_session_id AS activeSessionId
      FROM panes WHERE pane_id = ?
    `).get(paneId);
    return (row as PaneRow | undefined) ?? null;
  }

  listPanes(): PaneRow[] {
    return this.db.prepare(`
      SELECT pane_id AS paneId, tool, active_session_id AS activeSessionId FROM panes
    `).all() as PaneRow[];
  }

  /** A tab was replaced by a new row (reopen, restart): the panes that showed
   *  it show the new one. */
  replacePaneActive(oldId: string, newId: string): number {
    return this.db.prepare(`
      UPDATE panes SET active_session_id = ? WHERE active_session_id = ?
    `).run(newId, oldId).changes;
  }

  addHistory(h: HistoryRow): void {
    this.db.prepare(`
      INSERT INTO history (tool, name, path, used_at)
      VALUES (@tool, @name, @path, @usedAt)
      ON CONFLICT(tool, path) DO UPDATE SET
        name = excluded.name,
        used_at = excluded.used_at
    `).run(h);
  }

  listHistory(tool: Tool): HistoryRow[] {
    return this.db.prepare(`
      SELECT tool, name, path, used_at AS usedAt
      FROM history WHERE tool = ?
      ORDER BY used_at DESC
    `).all(tool) as HistoryRow[];
  }

  updateTabLabel(id: string, label: string): boolean {
    const info = this.db.prepare(`UPDATE sessions SET tab_label = ? WHERE id = ?`).run(label, id);
    return info.changes > 0;
  }

  /** Pin (timestamp = pin order) or unpin (null) a tab. */
  updatePinnedAt(id: string, pinnedAt: number | null): boolean {
    const info = this.db.prepare(`UPDATE sessions SET pinned_at = ? WHERE id = ?`).run(pinnedAt, id);
    return info.changes > 0;
  }

  /** The tab's note; null removes it. */
  updateTabNote(id: string, note: string | null): boolean {
    const info = this.db.prepare(`UPDATE sessions SET tab_note = ? WHERE id = ?`).run(note, id);
    return info.changes > 0;
  }

  /** The tab's model and effort; null = the CLI's default. */
  updateTabModel(id: string, model: string | null, effort: string | null): boolean {
    const info = this.db.prepare(`UPDATE sessions SET model = ?, effort = ? WHERE id = ?`).run(model, effort, id);
    return info.changes > 0;
  }

  updatePaneId(id: string, paneId: string): boolean {
    const info = this.db.prepare(`UPDATE sessions SET pane_id = ? WHERE id = ?`).run(paneId, id);
    return info.changes > 0;
  }

  // ─── 세로탭 그룹 ─────────────────────────────────────────────────────

  listGroups(): TabGroupRow[] {
    const rows = this.db.prepare(`
      SELECT id, name, layout, sort_order AS sortOrder, collapsed, color, closed_at AS closedAt FROM tab_groups
      ORDER BY sort_order, id
    `).all() as (Omit<TabGroupRow, 'collapsed' | 'color'> & { collapsed: number; color: string | null })[];
    return rows.map((r) => ({ ...r, collapsed: r.collapsed !== 0, color: asGroupColor(r.color) }));
  }

  createGroup(g: Omit<TabGroupRow, 'collapsed' | 'color' | 'closedAt'> & { color?: GroupColor | null }, now: number): void {
    this.db.prepare(`
      INSERT INTO tab_groups (id, name, layout, sort_order, collapsed, created_at, color)
      VALUES (@id, @name, @layout, @sortOrder, 0, @now, @color)
    `).run({ ...g, color: g.color ?? null, now });
  }

  updateGroup(id: string, patch: Partial<Omit<TabGroupRow, 'id'>>): boolean {
    const sets: string[] = [];
    const params: Record<string, unknown> = { id };
    if (patch.name !== undefined) { sets.push('name = @name'); params.name = patch.name; }
    if (patch.layout !== undefined) { sets.push('layout = @layout'); params.layout = patch.layout; }
    if (patch.sortOrder !== undefined) { sets.push('sort_order = @sortOrder'); params.sortOrder = patch.sortOrder; }
    if (patch.collapsed !== undefined) { sets.push('collapsed = @collapsed'); params.collapsed = patch.collapsed ? 1 : 0; }
    // null clears the colour; undefined leaves it alone.
    if (patch.color !== undefined) { sets.push('color = @color'); params.color = patch.color; }
    // null reopens a closed group; a number is the time it was closed.
    if (patch.closedAt !== undefined) { sets.push('closed_at = @closedAt'); params.closedAt = patch.closedAt; }
    if (sets.length === 0) return this.listGroups().some((g) => g.id === id);
    return this.db.prepare(`UPDATE tab_groups SET ${sets.join(', ')} WHERE id = @id`).run(params).changes > 0;
  }

  maxGroupSortOrder(): number {
    const row = this.db.prepare(`SELECT MAX(sort_order) AS m FROM tab_groups`).get() as { m: number | null };
    return row.m ?? 0;
  }

  /** Remove a group; its tabs become ungrouped (never closed). */
  deleteGroup(id: string): boolean {
    let removed = false;
    this.db.transaction(() => {
      removed = this.db.prepare(`DELETE FROM tab_groups WHERE id = ?`).run(id).changes > 0;
      this.db.prepare(`UPDATE sessions SET group_id = NULL, group_slot = NULL WHERE group_id = ?`).run(id);
    })();
    return removed;
  }

  setSessionGroup(id: string, groupId: string | null, slot: number | null): boolean {
    return this.db.prepare(`UPDATE sessions SET group_id = ?, group_slot = ? WHERE id = ?`)
      .run(groupId, groupId === null ? null : slot, id).changes > 0;
  }

  getUiState(key: string): string | null {
    const row = this.db.prepare(`SELECT value FROM ui_state WHERE key = ?`).get(key) as
      { value: string | null } | undefined;
    return row?.value ?? null;
  }

  setUiState(key: string, value: string | null): void {
    this.db.prepare(`
      INSERT INTO ui_state (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value);
  }

  listAllHistory(): HistoryRow[] {
    return this.db.prepare(`
      SELECT tool, name, path, used_at AS usedAt FROM history
      ORDER BY used_at DESC
    `).all() as HistoryRow[];
  }

  removeHistory(tool: Tool, path: string): boolean {
    const info = this.db.prepare(`DELETE FROM history WHERE tool = ? AND path = ?`).run(tool, path);
    return info.changes > 0;
  }

  /**
   * History upsert for migration: like addHistory but keeps the NEWEST
   * used_at on conflict (so re-running the import never pushes a migrated
   * entry above the user's own more-recent clicks). Returns true if a row
   * was inserted or updated.
   */
  migrateHistory(h: { tool: string; name: string; path: string; usedAt: number }): boolean {
    const info = this.db.prepare(`
      INSERT INTO history (tool, name, path, used_at)
      VALUES (@tool, @name, @path, @usedAt)
      ON CONFLICT(tool, path) DO UPDATE SET
        name = excluded.name,
        used_at = MAX(history.used_at, excluded.used_at)
    `).run(h);
    return info.changes > 0;
  }

  /**
   * Insert an orphaned session only if no logically-equivalent session
   * (same tool+cwd+label, running or orphaned) already exists. Idempotent:
   * OR IGNORE also absorbs a repeat of the same migrated id. Returns true if
   * a row was actually inserted.
   */
  insertOrphanIfMissing(row: {
    id: string; tool: string; cwd: string; command: string;
    paneId: string | null; tabLabel: string; createdAt: number; lastSeenAt: number;
  }): boolean {
    const info = this.db.prepare(`
      INSERT OR IGNORE INTO sessions
        (id, tool, cwd, command, profile, pane_id, tab_label,
         cli_session_id, status, exit_code, created_at, last_seen_at, closed_at, tab_order)
      SELECT
        @id, @tool, @cwd, @command, NULL, @paneId, @tabLabel,
        NULL, 'orphaned', NULL, @createdAt, @lastSeenAt, @lastSeenAt, ${NEXT_TAB_ORDER}
      WHERE NOT EXISTS (
        SELECT 1 FROM sessions
        WHERE tool = @tool AND cwd = @cwd
          AND COALESCE(tab_label, '') = COALESCE(@tabLabel, '')
          AND status IN ('running', 'orphaned')
      )
    `).run(row);
    return info.changes > 0;
  }

  /** Run `fn` inside a single transaction. Rolls back if it throws. */
  transaction(fn: () => void): void {
    this.db.transaction(fn)();
  }

  /** A copy of the whole DB at `destPath` (which must not exist), including
   *  what is still in the WAL. Synchronous: the DB is well under a megabyte. */
  copyTo(destPath: string): void {
    this.db.prepare(`VACUUM INTO ?`).run(destPath);
  }
}
