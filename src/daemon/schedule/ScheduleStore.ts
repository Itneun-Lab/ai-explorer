/**
 * Tab schedules and their run log, in the app's session.db (tables in
 * store/schema.sql). See docs/superpowers/specs/2026-12-07-tab-schedule-design.md.
 */
import type { RunOutcome } from '../../shared/api.js';
import type Database from 'better-sqlite3';
import type { ScheduleWhen } from './scheduleTime.js';
export type { RunOutcome } from '../../shared/api.js';

export interface ScheduleRow {
  id: string;
  name: string;
  /** The target tab's current row id (follows reopen). */
  sessionId: string;
  /** The tab's name when the schedule was added. */
  targetLabel: string | null;
  when: ScheduleWhen;
  prompt: string;
  enabled: boolean;
  createdAt: number;
  /** The latest slot already handled (run, missed or skipped). */
  lastSlotAt: number | null;
}

export interface RunRow {
  id: number;
  scheduleId: string;
  scheduleName: string;
  targetLabel: string | null;
  slotAt: number;
  /** Started from the panel or the skill (run now), not by the clock. */
  manual: boolean;
  startedAt: number;
  deliveredAt: number | null;
  /** The tab row the prompt went to. */
  sessionId: string | null;
  outcome: RunOutcome;
  reason: string | null;
  /** How the work the prompt started ended. */
  workState: 'done' | 'input' | null;
  workEndAt: number | null;
}

export type NewRun = Omit<RunRow, 'id'>;
export type RunPatch = Partial<Omit<RunRow, 'id' | 'scheduleId'>>;

interface ScheduleDbRow {
  id: string; name: string; session_id: string; target_label: string | null; kind: string;
  time_hm: string | null; days: number | null; once_at: number | null; prompt: string;
  enabled: number; created_at: number; last_slot_at: number | null;
}

interface RunDbRow {
  id: number; schedule_id: string; schedule_name: string; target_label: string | null; slot_at: number;
  manual: number; started_at: number; delivered_at: number | null; session_id: string | null;
  outcome: string; reason: string | null; work_state: string | null; work_end_at: number | null;
}

const RUN_COLUMNS: Record<keyof RunPatch, string> = {
  scheduleName: 'schedule_name', targetLabel: 'target_label', slotAt: 'slot_at', manual: 'manual',
  startedAt: 'started_at', deliveredAt: 'delivered_at', sessionId: 'session_id', outcome: 'outcome',
  reason: 'reason', workState: 'work_state', workEndAt: 'work_end_at',
};

function toSchedule(r: ScheduleDbRow): ScheduleRow {
  const when: ScheduleWhen = r.kind === 'once'
    ? { kind: 'once', onceAt: r.once_at ?? 0 }
    : { kind: 'daily', timeHm: r.time_hm ?? '', days: r.days };
  return {
    id: r.id, name: r.name, sessionId: r.session_id, targetLabel: r.target_label, when,
    prompt: r.prompt, enabled: r.enabled !== 0, createdAt: r.created_at, lastSlotAt: r.last_slot_at,
  };
}

function toRun(r: RunDbRow): RunRow {
  return {
    id: r.id, scheduleId: r.schedule_id, scheduleName: r.schedule_name, targetLabel: r.target_label,
    slotAt: r.slot_at, manual: r.manual !== 0, startedAt: r.started_at, deliveredAt: r.delivered_at,
    sessionId: r.session_id, outcome: r.outcome as RunOutcome, reason: r.reason,
    workState: r.work_state === 'done' || r.work_state === 'input' ? r.work_state : null,
    workEndAt: r.work_end_at,
  };
}

function runParams(r: NewRun): Record<string, unknown> {
  return {
    schedule_id: r.scheduleId, schedule_name: r.scheduleName, target_label: r.targetLabel, slot_at: r.slotAt,
    manual: r.manual ? 1 : 0, started_at: r.startedAt, delivered_at: r.deliveredAt, session_id: r.sessionId,
    outcome: r.outcome, reason: r.reason, work_state: r.workState, work_end_at: r.workEndAt,
  };
}

const INSERT_RUN = `
  INSERT INTO schedule_runs (schedule_id, schedule_name, target_label, slot_at, manual, started_at,
    delivered_at, session_id, outcome, reason, work_state, work_end_at)
  VALUES (@schedule_id, @schedule_name, @target_label, @slot_at, @manual, @started_at,
    @delivered_at, @session_id, @outcome, @reason, @work_state, @work_end_at)`;

/** A run the last app exit cut off; `turnedOff`: its one-time schedule was
 *  turned off with it. */
export interface InterruptedRun { name: string; label: string | null; turnedOff: boolean }

export class ScheduleStore {
  constructor(private readonly db: Database.Database) {}

  add(s: ScheduleRow): void {
    this.db.prepare(`
      INSERT INTO schedules (id, name, session_id, target_label, kind, time_hm, days, once_at, prompt,
        enabled, created_at, last_slot_at)
      VALUES (@id, @name, @session_id, @target_label, @kind, @time_hm, @days, @once_at, @prompt,
        @enabled, @created_at, @last_slot_at)
    `).run({
      id: s.id, name: s.name, session_id: s.sessionId, target_label: s.targetLabel, kind: s.when.kind,
      time_hm: s.when.kind === 'daily' ? s.when.timeHm : null,
      days: s.when.kind === 'daily' ? s.when.days : null,
      once_at: s.when.kind === 'once' ? s.when.onceAt : null,
      prompt: s.prompt, enabled: s.enabled ? 1 : 0, created_at: s.createdAt, last_slot_at: s.lastSlotAt,
    });
  }

  list(): ScheduleRow[] {
    return (this.db.prepare(`SELECT * FROM schedules ORDER BY created_at, id`).all() as ScheduleDbRow[]).map(toSchedule);
  }

  get(id: string): ScheduleRow | null {
    const r = this.db.prepare(`SELECT * FROM schedules WHERE id = ?`).get(id) as ScheduleDbRow | undefined;
    return r ? toSchedule(r) : null;
  }

  count(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM schedules`).get() as { n: number }).n;
  }

  /** The run log keeps its rows (they carry the schedule's name). */
  remove(id: string): boolean {
    return this.db.prepare(`DELETE FROM schedules WHERE id = ?`).run(id).changes > 0;
  }

  /** Turning on with `handledUpTo` marks slots up to it handled (never moves
   *  the mark back), so the slots passed while off neither run nor show as
   *  missed. */
  setEnabled(id: string, on: boolean, handledUpTo: number | null = null): boolean {
    if (on && handledUpTo !== null) {
      return this.db.prepare(`
        UPDATE schedules SET enabled = 1,
          last_slot_at = CASE WHEN last_slot_at IS NULL OR last_slot_at < @h THEN @h ELSE last_slot_at END
        WHERE id = @id
      `).run({ id, h: handledUpTo }).changes > 0;
    }
    return this.db.prepare(`UPDATE schedules SET enabled = ? WHERE id = ?`).run(on ? 1 : 0, id).changes > 0;
  }

  setLastSlot(id: string, slot: number): void {
    this.db.prepare(`UPDATE schedules SET last_slot_at = ? WHERE id = ?`).run(slot, id);
  }

  /** Both times as they should read on a clock that was put back (clockFix). */
  setClock(id: string, t: { createdAt: number; lastSlotAt: number | null }): void {
    this.db.prepare(`UPDATE schedules SET created_at = ?, last_slot_at = ? WHERE id = ?`).run(t.createdAt, t.lastSlotAt, id);
  }

  /** A tab row was replaced by a new one: its schedules follow. */
  retarget(oldSessionId: string, newSessionId: string): number {
    return this.db.prepare(`UPDATE schedules SET session_id = ? WHERE session_id = ?`).run(newSessionId, oldSessionId).changes;
  }

  /** Marks `slot` handled and records its run in one transaction, so a crash
   *  between the two can neither run a slot twice nor lose its log row.
   *  Null when the slot was already handled or the schedule is gone. */
  claimSlot(id: string, slot: number, run: NewRun): number | null {
    const tx = this.db.transaction((): number | null => {
      const claimed = this.db.prepare(`
        UPDATE schedules SET last_slot_at = @slot
        WHERE id = @id AND (last_slot_at IS NULL OR last_slot_at < @slot)
      `).run({ id, slot }).changes;
      if (claimed === 0) return null;
      return Number(this.db.prepare(INSERT_RUN).run(runParams(run)).lastInsertRowid);
    });
    return tx();
  }

  insertRun(r: NewRun): number {
    return Number(this.db.prepare(INSERT_RUN).run(runParams(r)).lastInsertRowid);
  }

  updateRun(id: number, patch: RunPatch): void {
    const sets: string[] = [];
    const params: Record<string, unknown> = { id };
    for (const [key, value] of Object.entries(patch) as [keyof RunPatch, unknown][]) {
      const col = RUN_COLUMNS[key];
      if (!col || value === undefined) continue;
      sets.push(`${col} = @${col}`);
      params[col] = key === 'manual' ? (value ? 1 : 0) : value;
    }
    if (sets.length === 0) return;
    this.db.prepare(`UPDATE schedule_runs SET ${sets.join(', ')} WHERE id = @id`).run(params);
  }

  getRun(id: number): RunRow | null {
    const r = this.db.prepare(`SELECT * FROM schedule_runs WHERE id = ?`).get(id) as RunDbRow | undefined;
    return r ? toRun(r) : null;
  }

  /** Newest first; `scheduleIds` limits it to those schedules. */
  listRuns(limit: number, scheduleIds?: readonly string[]): RunRow[] {
    if (scheduleIds && scheduleIds.length === 0) return [];
    const rows = scheduleIds
      ? this.db.prepare(`
          SELECT * FROM schedule_runs WHERE schedule_id IN (SELECT value FROM json_each(?))
          ORDER BY started_at DESC, id DESC LIMIT ?
        `).all(JSON.stringify(scheduleIds), limit)
      : this.db.prepare(`SELECT * FROM schedule_runs ORDER BY started_at DESC, id DESC LIMIT ?`).all(limit);
    return (rows as RunDbRow[]).map(toRun);
  }

  /** Keeps the newest `keep` rows; a waiting run is never dropped. */
  pruneRuns(keep: number): void {
    this.db.prepare(`
      DELETE FROM schedule_runs WHERE outcome != 'waiting' AND id NOT IN (
        SELECT id FROM schedule_runs ORDER BY started_at DESC, id DESC LIMIT ?
      )
    `).run(keep);
  }

  /** At start-up: runs left waiting by the last session end as failed, and a
   *  one-time schedule whose (clock) run that was is turned off — it does not
   *  try again. Returns the runs that ended, to tell the user. */
  failWaiting(reason: string): InterruptedRun[] {
    const tx = this.db.transaction(() => {
      const cut = this.db.prepare(`
        SELECT r.schedule_name AS name, r.target_label AS label,
               CASE WHEN r.manual = 0 AND s.kind = 'once' AND s.enabled = 1 THEN s.id END AS offId
        FROM schedule_runs r LEFT JOIN schedules s ON s.id = r.schedule_id
        WHERE r.outcome = 'waiting'
        ORDER BY r.started_at, r.id
      `).all() as { name: string; label: string | null; offId: string | null }[];
      this.db.prepare(`
        UPDATE schedule_runs SET outcome = 'failed', reason = ?, work_end_at = NULL
        WHERE outcome = 'waiting'
      `).run(reason);
      const off = this.db.prepare(`UPDATE schedules SET enabled = 0 WHERE id = ?`);
      for (const r of cut) if (r.offId !== null) off.run(r.offId);
      return cut.map((r) => ({ name: r.name, label: r.label, turnedOff: r.offId !== null }));
    });
    return tx();
  }
}
